#!/usr/bin/env node
// ado — a única porta da factory para o Azure DevOps.
// Saída: sempre um objeto JSON. Código de saída: 0 ok · 2 login · 3 não encontrado ·
// 4 conflito · 5 configuração · 1 outro erro. Rodar duas vezes nunca duplica nada.
//
// Uso: node ado.mjs <grupo> <comando> [--opções]
//   doctor [--for prd|deliver|release|setup]
//   whoami
//   repos [--fetch [--update]]             repos do projeto, quais têm a factory, onde está o clone
//   sprint current
//   wi show|create|update|search|link|deps|claim|release|state|comment|attach|sprint|task
//   pr create|status|threads|reply
//   branch ensure
//   setup check | apply [--only states,team,branches,policies] [--shared]
// Na pasta de trabalho (fora de um clone), comandos de um repo só pedem --repo <nome>.

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { FactoryError, isEntryPoint, parseArgs, required, run, toId } from './lib/cli.mjs';
import { git, resolveConfig } from './lib/config.mjs';
import { clockSkewSeconds } from './lib/http.mjs';
import * as api from './lib/ado-api.mjs';
import { appendMark } from './lib/runs.mjs';

const PR_DESCRIPTION_LIMIT = 4000;

// ---------- utilidades ----------

function readFileArg(path) {
  if (!existsSync(path)) throw new FactoryError('config', `Arquivo não encontrado: ${path}`);
  return readFileSync(path, 'utf8');
}

function wiqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function typeName(cfg, value) {
  if (!value) return cfg.types.feature;
  const key = String(value).toLowerCase();
  if (key === 'feature' || key === 'story' || key === 'user story') return cfg.types.feature;
  if (key === 'bug' || key === 'bugfix' || key === 'hotfix') return cfg.types.bug;
  if (key === 'group') return cfg.types.group;
  if (key === 'task') return cfg.types.task;
  return value;
}

function stateName(cfg, value) {
  if (!value) return value;
  return cfg.states[value] ?? value;
}

/**
 * Os estados que o agente pode escrever. Integrated, Validating e Closed só mudam no merge da PR
 * (pela descrição `<Estado> #id`); escrever neles à mão faria o board mentir.
 */
function agentState(cfg, value) {
  const name = stateName(cfg, value);
  const mergeOnly = [cfg.states.integrated, cfg.states.qa, cfg.states.closed];
  if (mergeOnly.includes(name)) {
    throw new FactoryError('config', `O estado "${name}" muda sozinho no merge da PR; a factory não o escreve.`, 'Use new, ready, running, review ou removed.');
  }
  return name;
}

const isBugType = (cfg, type) => String(type).toLowerCase() === String(cfg.types.bug).toLowerCase();

function workItemUrl(cfg, id) {
  return `${cfg.orgUrl}/${encodeURIComponent(cfg.project)}/_workitems/edit/${id}`;
}

function apiWorkItemUrl(cfg, id) {
  return `${cfg.orgUrl}/_apis/wit/workItems/${id}`;
}

function prUrl(cfg, id) {
  return `${cfg.orgUrl}/${encodeURIComponent(cfg.project)}/_git/${encodeURIComponent(cfg.repo)}/pullrequest/${id}`;
}

function idFromUrl(url) {
  const m = String(url ?? '').match(/\/workItems\/(\d+)$/i);
  return m ? Number(m[1]) : null;
}

function splitIds(value) {
  if (value === undefined || value === true) return [];
  return String(value)
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((v) => toId(v, 'wi'));
}

function sameUser(a, b) {
  if (!a || !b) return false;
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

const REL = {
  related: 'System.LinkTypes.Related',
  predecessor: 'System.LinkTypes.Dependency-Reverse',
  successor: 'System.LinkTypes.Dependency-Forward',
  parent: 'System.LinkTypes.Hierarchy-Reverse',
  child: 'System.LinkTypes.Hierarchy-Forward',
};

/** O repo de um PRD vem da tag `repo:<nome>`; PRD sem a tag é de projeto com um repo só. */
function repoTag(tags) {
  return String(tags ?? '').split(';').map((t) => t.trim()).find((t) => t.startsWith('repo:'))?.slice(5) ?? null;
}

function summarize(cfg, item) {
  const f = item.fields ?? {};
  const relations = item.relations ?? [];
  const byRel = (rel) => relations.filter((r) => r.rel === rel).map((r) => idFromUrl(r.url)).filter(Boolean);
  return {
    id: item.id,
    rev: item.rev,
    type: f['System.WorkItemType'],
    title: f['System.Title'],
    state: f['System.State'],
    assignedTo: f['System.AssignedTo']?.uniqueName ?? f['System.AssignedTo'] ?? null,
    tags: f['System.Tags'] ? String(f['System.Tags']).split(';').map((t) => t.trim()).filter(Boolean) : [],
    description: f['System.Description'] || f['Microsoft.VSTS.TCM.ReproSteps'] || '',
    descriptionFormat: item.multilineFieldsFormat?.['System.Description'] ?? item.multilineFieldsFormat?.['Microsoft.VSTS.TCM.ReproSteps'] ?? 'Html',
    url: item._links?.html?.href ?? workItemUrl(cfg, item.id),
    related: byRel(REL.related),
    dependsOn: byRel(REL.predecessor),
    dependents: byRel(REL.successor),
    parent: byRel(REL.parent)[0] ?? null,
    children: byRel(REL.child),
    repo: repoTag(f['System.Tags']),
    iteration: f['System.IterationPath'] ?? null,
    hours: f['Microsoft.VSTS.Scheduling.CompletedWork'] ?? null,
    attachments: relations.filter((r) => r.rel === 'AttachedFile').map((r) => ({ name: r.attributes?.name, url: r.url })),
    pullRequests: relations.filter((r) => r.rel === 'ArtifactLink' && /PullRequestId/i.test(r.url)).map((r) => r.url),
  };
}

/** O dossiê vai na descrição; no Bug, também em Repro Steps, que é o campo que o formulário mostra. */
function descriptionOps(markdown, isBug = false) {
  const fields = ['System.Description', ...(isBug ? ['Microsoft.VSTS.TCM.ReproSteps'] : [])];
  return fields.flatMap((field) => [
    { op: 'add', path: `/fields/${field}`, value: markdown },
    { op: 'add', path: `/multilineFieldsFormat/${field}`, value: 'Markdown' },
  ]);
}

function relationOp(cfg, rel, targetId) {
  return { op: 'add', path: '/relations/-', value: { rel, url: apiWorkItemUrl(cfg, targetId) } };
}

// ---------- doctor ----------

const SCOPES = {
  prd: ['node', 'remote', 'token', 'project', 'identity', 'states', 'tasks'],
  deliver: ['node', 'remote', 'token', 'project', 'identity', 'states', 'branches', 'policies', 'recipe', 'services', 'tasks'],
  release: ['node', 'remote', 'token', 'project', 'identity', 'states', 'branches'],
  setup: [],
};

const REQUIRED_STATES = ['new', 'ready', 'running', 'review', 'integrated', 'qa', 'closed'];

async function doctor(args) {
  const scope = String(args.for ?? 'deliver');
  if (!SCOPES[scope]) throw new FactoryError('config', `--for precisa ser prd, deliver, release ou setup (recebi "${scope}").`);
  const requiredChecks = new Set(SCOPES[scope]);
  const checks = [];
  const add = (id, ok, detail, fix) => checks.push({ id, ok, required: requiredChecks.has(id), detail, fix: ok ? undefined : fix });

  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= 20, `Node ${process.versions.node}`, 'Instale o Node 20 ou mais novo.');

  let cfg;
  try {
    cfg = resolveConfig({ repoOverride: args.repo && args.repo !== true ? String(args.repo) : null });
    const where = cfg.repo ?? `pasta de trabalho com ${cfg.workspace.members.length} clone(s): ${cfg.workspace.members.map((m) => m.name).join(', ')}`;
    add('remote', true, `${cfg.org} / ${cfg.project} / ${where}`);
  } catch (err) {
    add('remote', false, err.message, err.fix);
    return finishDoctor(checks);
  }

  try {
    await api.me(cfg).then((user) => {
      add('token', true, 'login do Azure CLI válido');
      add('identity', Boolean(user.email), `${user.name ?? '?'} <${user.email ?? 'sem e-mail'}>`, 'A conta do az login não tem e-mail no Azure DevOps; use a conta da organização.');
    });
  } catch (err) {
    add('token', false, err.message, err.fix ?? 'Rode `az login` no tenant da organização.');
    return finishDoctor(checks);
  }

  // Na pasta de trabalho só dá para conferir o projeto; branches, policies e receita são de cada
  // repo (rode `doctor --repo <nome>` para um deles).
  let repo = null;
  try {
    if (cfg.repo) {
      repo = await api.getRepo(cfg);
      add('project', true, `repo ${repo.name}, branch padrão ${repo.defaultBranch ?? '?'}`);
    } else {
      const project = await api.getProject(cfg);
      add('project', true, `projeto ${project.name}`);
    }
  } catch (err) {
    add('project', false, err.message, 'Confira se sua conta tem acesso ao projeto e ao repositório no Azure DevOps.');
    return finishDoctor(checks);
  }

  const mainBranch = String(repo?.defaultBranch ?? 'refs/heads/main').replace('refs/heads/', '');
  const wanted = [mainBranch, cfg.branches.qa, cfg.branches.develop];
  if (repo) {
    const missingBranches = [];
    for (const name of wanted) {
      if (!(await api.getBranch(cfg, repo.id, name))) missingBranches.push(name);
    }
    add('branches', missingBranches.length === 0, missingBranches.length ? `faltam: ${missingBranches.join(', ')}` : wanted.join(', '), 'Rode /setup: ele cria as branches que faltam.');
  }

  const missingStates = [];
  for (const type of [cfg.types.feature, cfg.types.bug]) {
    try {
      const names = (await api.getTypeStates(cfg, type)).map((s) => s.name);
      for (const key of REQUIRED_STATES) {
        if (!names.includes(cfg.states[key])) missingStates.push(`${type}: ${cfg.states[key]}`);
      }
    } catch (err) {
      missingStates.push(`${type}: ${err.message}`);
    }
  }
  add('states', missingStates.length === 0, missingStates.length ? `faltam: ${missingStates.join('; ')}` : 'todos os estados existem', 'O admin da organização roda /setup uma vez (ou segue docs/ADMIN.md).');

  // As tasks de horas (a do PO e a do dev, que usa o tipo do repo) precisam do tipo e do campo de
  // horas: sem isso, o registro só falharia no fim da sessão, com a pessoa já esperando.
  const taskProblems = [];
  for (const type of [...new Set([cfg.types.task, cfg.taskType].filter(Boolean))]) {
    try {
      const fields = (await api.getTypeFields(cfg, type)).map((f) => f.referenceName);
      if (!fields.includes('Microsoft.VSTS.Scheduling.CompletedWork')) taskProblems.push(`${type}: sem o campo Completed Work`);
    } catch (err) {
      taskProblems.push(`${type}: ${err instanceof FactoryError && err.code === 'not_found' ? 'o tipo não existe no processo' : err.message}`);
    }
  }
  add(
    'tasks',
    taskProblems.length === 0,
    taskProblems.length ? taskProblems.join('; ') : `tasks de horas: ${[...new Set([cfg.types.task, cfg.taskType].filter(Boolean))].join(', ')}`,
    'Use em "ado.taskType" (.factory/project.json) um tipo de task do projeto que tenha Completed Work e Remaining Work, ou peça ao admin para pôr os campos no tipo (docs/ADMIN.md).',
  );

  if (repo) {
    try {
      const types = await api.policyTypes(cfg);
      const reviewersType = types.find((t) => t.displayName === 'Minimum number of reviewers');
      const unprotected = [];
      for (const name of wanted) {
        const configs = await api.policyConfigurations(cfg, repo.id, `refs/heads/${name}`);
        if (!configs.some((c) => c.type?.id === reviewersType?.id && c.isEnabled)) unprotected.push(name);
      }
      add('policies', unprotected.length === 0, unprotected.length ? `sem aprovação obrigatória: ${unprotected.join(', ')}` : 'aprovação obrigatória nas três branches', 'Rode /setup (com permissão de Project Administrator) para aplicar as policies.');
    } catch (err) {
      add('policies', false, err.message, 'Confira as branch policies em Project Settings > Repositories > Policies.');
    }

    // Repo sem tela (job, CLI, biblioteca) não tem app para subir: start/ready só com e2e.
    const recipe = cfg.run ?? {};
    const needed = ['install', 'test', ...(recipe.e2e ? ['start', 'ready'] : [])];
    const missingRecipe = needed.filter((k) => !recipe[k]);
    add('recipe', missingRecipe.length === 0, missingRecipe.length ? `faltam em .factory/project.json: ${missingRecipe.join(', ')}` : 'receita de execução completa', 'Rode /setup para descobrir e provar a receita de execução.');

    // Sem relatório de teste, o relatório de entrega não tem como conferir cada AC. Só avisa: o run
    // funciona, mas sai com ressalva.
    const acceptance = [recipe.e2e && recipe.e2eReport ? 'e2eReport' : null, recipe.testReport ? 'testReport' : null].filter(Boolean);
    add('acceptance', acceptance.length > 0, acceptance.length ? `critérios de aceite conferidos por: ${acceptance.join(', ')}` : 'a receita não gera relatório de teste: os critérios de aceite sairiam sem conferência', 'Grave em .factory/project.json o "testReport" (JUnit XML ou TRX do comando test) ou, em repo com tela, o "e2eReport".');

    // O aceite do front sobe a API do clone vizinho: sem o clone, o e2e não roda.
    const services = Array.isArray(recipe.services) ? recipe.services : [];
    if (services.length) {
      const cloned = cfg.workspace.members.map((m) => m.name.toLowerCase());
      const missing = services.map((svc) => String(svc?.repo ?? '')).filter((name) => !cloned.includes(name.toLowerCase()));
      add('services', missing.length === 0, missing.length ? `sem clone na pasta de trabalho: ${missing.join(', ')}` : `serviços: ${services.map((svc) => svc.repo).join(', ')}`, `Clone ${missing.join(', ')} ao lado deste repo (${cfg.workspace.root}).`);
    }
  }

  const skew = clockSkewSeconds();
  if (skew !== null) {
    add('clock', Math.abs(skew) <= 120, `relógio local ${skew >= 0 ? 'adiantado' : 'atrasado'} ${Math.abs(skew)} s em relação ao Azure DevOps`, 'Acerte o relógio da máquina; as durações do run dependem dele.');
  }

  return finishDoctor(checks);
}

function finishDoctor(checks) {
  const failing = checks.filter((c) => c.required && !c.ok);
  if (failing.length) {
    throw new FactoryError('config', `${failing.length} item(ns) para consertar antes de seguir.`, failing[0].fix, { checks });
  }
  return { checks };
}

// ---------- work items ----------

async function wiShow(cfg, args) {
  const id = toId(required(args, 'id'));
  return { item: summarize(cfg, await api.getWorkItem(cfg, id)) };
}

async function findByKey(cfg, key) {
  const ids = await api.wiql(
    cfg,
    `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Tags] CONTAINS ${wiqlString(`factory-key:${key}`)}`,
  );
  return ids[0] ?? null;
}

async function wiCreate(cfg, args) {
  const type = typeName(cfg, args.type);
  const title = required(args, 'title');
  const description = args['description-file'] ? readFileArg(args['description-file']) : '';
  const key = args.key && args.key !== true ? String(args.key) : null;
  const state = args.state ? stateName(cfg, args.state) : null;
  if (state && ![cfg.states.new, cfg.states.ready].includes(state)) {
    throw new FactoryError('config', `Item novo nasce em "${cfg.states.new}" ou "${cfg.states.ready}" (recebi "${state}").`);
  }

  if (key) {
    const existing = await findByKey(cfg, key);
    if (existing) {
      // Rodar de novo recupera o item e aplica o que mudou, enquanto ele ainda é do PO.
      const current = summarize(cfg, await api.getWorkItem(cfg, existing));
      const ops = [];
      if ([cfg.states.new, cfg.states.ready].includes(current.state)) {
        if (description && description !== current.description) ops.push(...descriptionOps(description, isBugType(cfg, current.type)));
        if (state && state !== current.state) ops.push({ op: 'add', path: '/fields/System.State', value: state });
      }
      if (!ops.length) return { created: false, updated: false, item: current };
      return { created: false, updated: true, item: summarize(cfg, await api.updateWorkItem(cfg, existing, ops)) };
    }
  }

  const tags = [];
  if (key) tags.push(`factory-key:${key}`);
  if (args.tags && args.tags !== true) tags.push(...String(args.tags).split(';').map((t) => t.trim()).filter(Boolean));

  const ops = [{ op: 'add', path: '/fields/System.Title', value: title }];
  if (description) ops.push(...descriptionOps(description, isBugType(cfg, type)));
  if (tags.length) ops.push({ op: 'add', path: '/fields/System.Tags', value: tags.join('; ') });
  if (args.parent) ops.push(relationOp(cfg, REL.parent, toId(args.parent, 'parent')));
  for (const id of splitIds(args.related)) ops.push(relationOp(cfg, REL.related, id));
  for (const id of splitIds(args['depends-on'])) ops.push(relationOp(cfg, REL.predecessor, id));

  let item = await api.createWorkItem(cfg, type, ops);
  if (state && state !== item.fields?.['System.State']) {
    item = await api.updateWorkItem(cfg, item.id, [{ op: 'add', path: '/fields/System.State', value: state }]);
  }
  return { created: true, item: summarize(cfg, item) };
}

async function wiUpdate(cfg, args) {
  const id = toId(required(args, 'id'));
  const current = summarize(cfg, await api.getWorkItem(cfg, id));
  const ops = [];
  if (args.title && args.title !== true) ops.push({ op: 'add', path: '/fields/System.Title', value: args.title });
  if (args['description-file']) ops.push(...descriptionOps(readFileArg(args['description-file']), isBugType(cfg, current.type)));
  if (args.state) ops.push({ op: 'add', path: '/fields/System.State', value: agentState(cfg, args.state) });
  if (args['add-tags'] && args['add-tags'] !== true) {
    const merged = [...new Set([...current.tags, ...String(args['add-tags']).split(';').map((t) => t.trim()).filter(Boolean)])];
    ops.push({ op: 'add', path: '/fields/System.Tags', value: merged.join('; ') });
  }
  if (!ops.length) throw new FactoryError('config', 'Nada para atualizar.', 'Passe --title, --description-file, --state ou --add-tags.');
  return { item: summarize(cfg, await api.updateWorkItem(cfg, id, ops)) };
}

async function wiSearch(cfg, args) {
  const clauses = ['[System.TeamProject] = @project'];
  // --type-name usa o nome literal do tipo (ex.: "Feature" da factory antiga), sem os apelidos.
  const kind = String(args.type ?? 'all').toLowerCase();
  const types = args['type-name'] && args['type-name'] !== true
    ? [String(args['type-name'])]
    : kind === 'all' ? [cfg.types.feature, cfg.types.bug] : [typeName(cfg, kind)];
  clauses.push(`[System.WorkItemType] IN (${types.map(wiqlString).join(', ')})`);
  if (args.state && args.state !== true) {
    const states = String(args.state).split(',').map((s) => stateName(cfg, s.trim()));
    clauses.push(`[System.State] IN (${states.map(wiqlString).join(', ')})`);
  }
  if (args.text && args.text !== true) {
    const t = wiqlString(args.text);
    clauses.push(`([System.Title] CONTAINS ${t} OR [System.Description] CONTAINS ${t})`);
  }
  if (args.tag && args.tag !== true) clauses.push(`[System.Tags] CONTAINS ${wiqlString(args.tag)}`);
  if (args.mine) clauses.push('[System.AssignedTo] = @me');
  if (args.parent && args.parent !== true) clauses.push(`[System.Parent] = ${toId(args.parent, 'parent')}`);
  const query = `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(' AND ')} ORDER BY [Microsoft.VSTS.Common.StackRank] ASC, [System.Id] ASC`;
  const top = Number(args.top ?? 20);
  const ids = (await api.wiql(cfg, query, top)).slice(0, top);
  const fields = ['System.Id', 'System.Title', 'System.State', 'System.WorkItemType', 'System.AssignedTo', 'System.Tags', 'System.Parent'];
  const items = await api.getWorkItems(cfg, ids, fields);
  const byId = new Map(items.map((i) => [i.id, i]));
  const prefix = args['tag-prefix'] && args['tag-prefix'] !== true ? String(args['tag-prefix']) : null;
  const hasPrefix = (i) => String(i.fields['System.Tags'] ?? '').split(';').some((t) => t.trim().startsWith(prefix));
  return {
    items: ids
      .map((id) => byId.get(id))
      .filter(Boolean)
      .filter((i) => !prefix || hasPrefix(i))
      .map((i) => ({
        id: i.id,
        type: i.fields['System.WorkItemType'],
        title: i.fields['System.Title'],
        state: i.fields['System.State'],
        assignedTo: i.fields['System.AssignedTo']?.uniqueName ?? null,
        tags: i.fields['System.Tags'] ?? '',
        repo: repoTag(i.fields['System.Tags']),
        parent: i.fields['System.Parent'] ?? null,
        url: workItemUrl(cfg, i.id),
      })),
  };
}

async function wiLink(cfg, args) {
  const id = toId(required(args, 'id'));
  const item = await api.getWorkItem(cfg, id);
  const relations = item.relations ?? [];
  const ops = [];
  const wanted = [
    ...splitIds(args.related).map((t) => [REL.related, t]),
    ...splitIds(args['depends-on']).map((t) => [REL.predecessor, t]),
    ...splitIds(args.parent).map((t) => [REL.parent, t]),
  ];
  if (!wanted.length) throw new FactoryError('config', 'Nada para linkar.', 'Passe --related <id>, --depends-on <id> ou --parent <id>.');
  const parentNow = relations.find((r) => r.rel === REL.parent);
  for (const [rel, target] of wanted) {
    // Um item só tem um pai: trocar de pai é decisão de gente, não do script.
    if (rel === REL.parent && parentNow && idFromUrl(parentNow.url) !== target) {
      throw new FactoryError('conflict', `O item #${id} já é filho de #${idFromUrl(parentNow.url)}.`, 'Mude o pai no board, se for o caso, e rode de novo.');
    }
    if (!relations.some((r) => r.rel === rel && idFromUrl(r.url) === target)) ops.push(relationOp(cfg, rel, target));
  }
  if (!ops.length) return { changed: false, item: summarize(cfg, item) };
  return { changed: true, item: summarize(cfg, await api.updateWorkItem(cfg, id, ops)) };
}

async function wiDeps(cfg, args) {
  const id = toId(required(args, 'id'));
  const item = summarize(cfg, await api.getWorkItem(cfg, id));
  if (!item.dependsOn.length) return { dependsOn: [], blocked: [] };
  const deps = await api.getWorkItems(cfg, item.dependsOn, ['System.Id', 'System.Title', 'System.State']);
  const done = new Set([cfg.states.integrated, cfg.states.qa, cfg.states.closed]);
  const list = deps.map((d) => ({ id: d.id, title: d.fields['System.Title'], state: d.fields['System.State'] }));
  return { dependsOn: list, blocked: list.filter((d) => !done.has(d.state)) };
}

async function wiClaim(cfg, args) {
  const id = toId(required(args, 'id'));
  const user = await api.me(cfg);
  const raw = await api.getWorkItem(cfg, id);
  const item = summarize(cfg, raw);

  // Retomada: o item já é desta pessoa, em execução ou com a PR aberta. Nada é escrito.
  if ([cfg.states.running, cfg.states.review].includes(item.state) && sameUser(item.assignedTo, user.email)) {
    appendMark(cfg, id, 'resumed');
    return { claimed: true, resumed: true, item };
  }
  if (item.state !== cfg.states.ready) {
    throw new FactoryError('conflict', `O item #${id} está em "${item.state}", não em "${cfg.states.ready}".`, 'Escolha um item em Ready, ou peça ao PO para mover este.', { item });
  }
  // Em Ready, o item no nome de quem o criou ainda é do PO: o board atribui o PRD ao autor, e isso
  // não é reserva. Atribuído a qualquer outra pessoa, alguém já combinou de fazer.
  const createdBy = raw.fields?.['System.CreatedBy']?.uniqueName ?? raw.fields?.['System.CreatedBy'] ?? null;
  const other = item.assignedTo && !sameUser(item.assignedTo, user.email) ? item.assignedTo : null;
  if (other && !(createdBy && sameUser(other, createdBy))) {
    throw new FactoryError('conflict', `O item #${id} já está atribuído a ${item.assignedTo}.`, 'Escolha outro item, ou combine com quem está com ele.', { item });
  }
  const updated = await api.updateWorkItem(cfg, id, [
    { op: 'test', path: '/rev', value: raw.rev },
    { op: 'add', path: '/fields/System.State', value: cfg.states.running },
    { op: 'add', path: '/fields/System.AssignedTo', value: user.email },
  ]);
  appendMark(cfg, id, 'claimed');
  return { claimed: true, resumed: false, ...(other ? { previousAssignee: other } : {}), item: summarize(cfg, updated) };
}

async function wiRelease(cfg, args) {
  const id = toId(required(args, 'id'));
  const updated = await api.updateWorkItem(cfg, id, [
    { op: 'add', path: '/fields/System.State', value: cfg.states.ready },
    { op: 'add', path: '/fields/System.AssignedTo', value: '' },
  ]);
  appendMark(cfg, id, 'released');
  return { item: summarize(cfg, updated) };
}

async function wiState(cfg, args) {
  const id = toId(required(args, 'id'));
  const to = agentState(cfg, required(args, 'to'));
  const current = summarize(cfg, await api.getWorkItem(cfg, id));
  if (current.state === to) return { changed: false, item: current };
  // O item nunca volta: depois do merge (Integrated, Validating, Closed) nada o move para trás.
  const merged = [cfg.states.integrated, cfg.states.qa, cfg.states.closed];
  if (merged.includes(current.state) && to !== cfg.states.removed) {
    return { changed: false, note: `O item já está em "${current.state}"; o merge passou na frente.`, item: current };
  }
  if (to === cfg.states.review && current.state !== cfg.states.running) {
    return { changed: false, note: `"${cfg.states.review}" só vem de "${cfg.states.running}"; o item está em "${current.state}".`, item: current };
  }
  return { changed: true, item: summarize(cfg, await api.updateWorkItem(cfg, id, [{ op: 'add', path: '/fields/System.State', value: to }])) };
}

const MARKER_EVENTS = { kickoff: 'go' };

async function wiComment(cfg, args) {
  const id = toId(required(args, 'id'));
  const marker = String(required(args, 'marker'));
  const body = readFileArg(required(args, 'file'));
  const tag = `[factory:${marker}]`;
  const comments = await api.listComments(cfg, id);
  if (comments.some((c) => String(c.text ?? '').includes(tag))) return { added: false, marker };
  const comment = await api.addComment(cfg, id, `${tag}\n\n${body}`);
  if (MARKER_EVENTS[marker]) appendMark(cfg, id, MARKER_EVENTS[marker]);
  return { added: true, marker, commentId: comment?.id };
}

async function wiAttach(cfg, args) {
  const id = toId(required(args, 'id'));
  const file = required(args, 'file');
  if (!existsSync(file)) throw new FactoryError('config', `Arquivo não encontrado: ${file}`);
  const name = args.name && args.name !== true ? String(args.name) : basename(file);
  const item = await api.getWorkItem(cfg, id);
  const existing = (item.relations ?? []).find((r) => r.rel === 'AttachedFile' && r.attributes?.name === name);
  if (existing) return { attached: false, name, url: existing.url };
  const upload = await api.uploadAttachment(cfg, name, readFileSync(file));
  await api.updateWorkItem(cfg, id, [
    { op: 'add', path: '/relations/-', value: { rel: 'AttachedFile', url: upload.url, attributes: { name, comment: 'factory' } } },
  ]);
  return { attached: true, name, url: upload.url };
}

// ---------- repos da pasta de trabalho ----------

/**
 * O clone local frente à develop do origin: dá para ler direto (Read/Grep) ou só pelo git? E a
 * memória do sistema: até onde `docs/system/product.md` foi revisado e o que entrou depois.
 */
function localGitInfo(dir, develop, update = false) {
  let fetched = true;
  try {
    execFileSync('git', ['fetch', 'origin', '--quiet'], {
      cwd: dir,
      stdio: 'ignore',
      timeout: 120000,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
  } catch {
    fetched = false;
  }
  const tryGit = (args) => {
    try {
      return git(args, dir);
    } catch {
      return null;
    }
  };
  const developSha = tryGit(['rev-parse', `origin/${develop}`]);
  const branch = tryGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const clean = tryGit(['status', '--porcelain']) === '';
  let head = tryGit(['rev-parse', 'HEAD']);
  // Clone limpo na develop e só atrás do origin: avançar é o mesmo que um pull, sem risco.
  let updated = false;
  if (update && developSha && head !== developSha && branch === develop && clean && tryGit(['merge-base', '--is-ancestor', 'HEAD', `origin/${develop}`]) !== null) {
    updated = tryGit(['merge', '--ff-only', '--quiet', `origin/${develop}`]) !== null;
    head = tryGit(['rev-parse', 'HEAD']);
  }
  const product = developSha ? tryGit(['show', `origin/${develop}:docs/system/product.md`]) : null;
  const reviewed = product?.match(/revisado-até:\s*([0-9a-f]{7,40})/i)?.[1] ?? null;
  const log = reviewed ? tryGit(['log', '--oneline', `${reviewed}..origin/${develop}`]) : null;
  const since = log === null ? null : log ? log.split('\n') : [];
  return {
    fetched,
    branch,
    updated,
    readDirect: Boolean(head && developSha && head === developSha && clean),
    docs: product !== null,
    reviewedUntil: reviewed,
    commitsSinceDocs: since?.slice(0, 30) ?? null,
    commitsSinceDocsTotal: since?.length ?? null,
  };
}

/**
 * Os repos do projeto, quais já têm a factory (project.json na develop) e onde está o clone local.
 * `--fetch` busca o origin de cada clone e diz como lê-lo; `--update` também avança (fast-forward)
 * o clone que está limpo na develop e só atrás do origin.
 */
async function reposList(cfg, args = {}) {
  const repos = await api.listRepos(cfg);
  const members = cfg.workspace.members;
  const out = [];
  for (const r of repos) {
    if (r.isDisabled) continue;
    const item = await api.getItem(cfg, r.id, '/.factory/project.json', cfg.branches.develop);
    const local = members.find((m) => m.name.toLowerCase() === r.name.toLowerCase());
    out.push({
      name: r.name,
      factory: Boolean(item),
      defaultBranch: String(r.defaultBranch ?? '').replace('refs/heads/', '') || null,
      local: local?.path ?? null,
      remoteUrl: r.remoteUrl,
      ...(args.fetch && local ? { git: localGitInfo(local.path, cfg.branches.develop, Boolean(args.update)) } : {}),
    });
  }
  return { workspace: cfg.workspace.root, repos: out.sort((a, b) => a.name.localeCompare(b.name)) };
}

// ---------- sprints e tasks ----------

/** Hoje em AAAA-MM-DD, no fuso da máquina: a sprint vale até o fim do último dia dela. */
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * A sprint em andamento. O Azure DevOps continua devolvendo a última sprint como "current" depois
 * que ela acaba, até alguém cadastrar a próxima; essa volta em `ended`, e nada entra nela.
 */
async function activeSprint(cfg) {
  const it = await api.currentIteration(cfg);
  if (!it) return { sprint: null, ended: null, note: `O time "${cfg.team}" não tem sprint atual.` };
  const finish = it.attributes?.finishDate ? String(it.attributes.finishDate).slice(0, 10) : null;
  if (finish && finish < today()) {
    return {
      sprint: null,
      ended: { name: it.name, finish },
      note: `O time "${cfg.team}" não tem sprint atual: a última, "${it.name}", terminou em ${finish}. Cadastre a próxima em Project settings > Team configuration > Iterations.`,
    };
  }
  return { sprint: it, ended: null, note: null };
}

async function sprintCurrent(cfg) {
  const { sprint: it, ended, note } = await activeSprint(cfg);
  if (!it) return { sprint: null, ...(ended ? { ended } : {}), note };
  return { sprint: { name: it.name, path: it.path, start: it.attributes?.startDate ?? null, finish: it.attributes?.finishDate ?? null } };
}

/** A sprint em que o item ou a task entra. Time que não existe conta como "sem sprint". */
async function sprintToJoin(cfg) {
  try {
    return await activeSprint(cfg);
  } catch (err) {
    if (err instanceof FactoryError && err.code === 'not_found') return { sprint: null, ended: null, note: `O time "${cfg.team}" não tem sprint atual.` };
    throw err;
  }
}

/** Põe o item na sprint atual do time, se ele ainda não está nela. */
async function wiSprint(cfg, args) {
  const id = toId(required(args, 'id'));
  const { sprint, ended, note } = await sprintToJoin(cfg);
  if (!sprint) return { changed: false, ...(ended ? { ended } : {}), note: `${note} O item fica onde está.` };
  const path = sprint.path;
  const item = summarize(cfg, await api.getWorkItem(cfg, id));
  if (item.iteration === path) return { changed: false, sprint: path };
  await api.updateWorkItem(cfg, id, [{ op: 'add', path: '/fields/System.IterationPath', value: path }]);
  return { changed: true, sprint: path };
}

function parseHours(value) {
  if (value === undefined || value === true) return null;
  const n = Number(String(value).replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) throw new FactoryError('config', `--hours precisa ser um número de horas (recebi "${value}").`);
  return Math.round(n * 100) / 100;
}

/**
 * Task de horas de um PRD (a do PO e a do dev). Identidade pela chave (`--key po-1234`): rodar de
 * novo atualiza a mesma task. Nasce na sprint atual, filha do PRD. As horas são sempre as que a
 * pessoa declarou; o tempo de máquina nunca vai para cá.
 */
async function wiTask(cfg, args) {
  const parentId = toId(required(args, 'id'));
  const key = `task-${required(args, 'key')}`;
  const hours = parseHours(args.hours);
  const state = args.state && args.state !== true ? cfg.taskStates[String(args.state).toLowerCase()] ?? String(args.state) : null;
  const closing = state === cfg.taskStates.closed;
  const assignee = args.assign === 'me' ? (await api.me(cfg)).email : args.assign && args.assign !== true ? String(args.assign) : null;

  const wanted = {};
  if (hours !== null) wanted['Microsoft.VSTS.Scheduling.CompletedWork'] = hours;
  if (closing) wanted['Microsoft.VSTS.Scheduling.RemainingWork'] = 0;
  if (assignee) wanted['System.AssignedTo'] = assignee;
  const fieldOps = Object.entries(wanted).map(([field, value]) => ({ op: 'add', path: `/fields/${field}`, value }));

  const existing = await findByKey(cfg, key);
  if (existing) {
    const raw = await api.getWorkItem(cfg, existing);
    const current = summarize(cfg, raw);
    const now = (field) => (field === 'System.AssignedTo' ? current.assignedTo : raw.fields?.[field]);
    const same = (a, b) => a !== undefined && a !== null && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
    const ops = fieldOps.filter((op) => !same(now(op.path.slice('/fields/'.length)), op.value));
    if (state && state !== current.state) ops.push({ op: 'add', path: '/fields/System.State', value: state });
    if (!ops.length) return { created: false, updated: false, task: current };
    return { created: false, updated: true, task: summarize(cfg, await api.updateWorkItem(cfg, existing, ops)) };
  }

  const title = required(args, 'title');
  // A task do dev usa o tipo do repo (Backend, Frontend...); a do PO, o tipo genérico.
  const type = args.type && args.type !== true ? typeName(cfg, args.type) : args.role === 'po' ? cfg.types.task : cfg.taskType ?? cfg.types.task;
  const parent = await api.getWorkItem(cfg, parentId);
  const { sprint, note } = await sprintToJoin(cfg);
  const iteration = sprint?.path ?? parent.fields?.['System.IterationPath'];
  const ops = [
    { op: 'add', path: '/fields/System.Title', value: title },
    { op: 'add', path: '/fields/System.Tags', value: `factory-key:${key}` },
    ...(parent.fields?.['System.AreaPath'] ? [{ op: 'add', path: '/fields/System.AreaPath', value: parent.fields['System.AreaPath'] }] : []),
    ...(iteration ? [{ op: 'add', path: '/fields/System.IterationPath', value: iteration }] : []),
    ...fieldOps,
    relationOp(cfg, REL.parent, parentId),
  ];
  let task = await api.createWorkItem(cfg, type, ops);
  if (state && state !== task.fields?.['System.State']) {
    task = await api.updateWorkItem(cfg, task.id, [{ op: 'add', path: '/fields/System.State', value: state }]);
  }
  return { created: true, ...(note ? { note: `${note} A task ficou na iteração do PRD.` } : {}), task: summarize(cfg, task) };
}

// ---------- pull requests ----------

function prLink(projectId, repoId, prId) {
  return `vstfs:///Git/PullRequestId/${projectId}%2F${repoId}%2F${prId}`;
}

async function ensurePrLinks(cfg, ids, projectId, repoId, prId) {
  const url = prLink(projectId, repoId, prId);
  for (const id of ids) {
    const item = await api.getWorkItem(cfg, id);
    const has = (item.relations ?? []).some((r) => r.rel === 'ArtifactLink' && String(r.url).toLowerCase() === url.toLowerCase());
    if (!has) {
      await api.updateWorkItem(cfg, id, [
        { op: 'add', path: '/relations/-', value: { rel: 'ArtifactLink', url, attributes: { name: 'Pull Request' } } },
      ]);
    }
  }
}

async function prCreate(cfg, args) {
  const source = required(args, 'source');
  const target = required(args, 'target');
  const title = required(args, 'title');
  const ids = splitIds(args.wi);
  let description = args['description-file'] ? readFileArg(args['description-file']).trim() : '';
  const onMerge = args['on-merge'] && args['on-merge'] !== true ? stateName(cfg, args['on-merge']) : null;
  if (onMerge && ids.length) {
    description += `${description ? '\n\n' : ''}${ids.map((id) => `${onMerge} #${id}`).join('\n')}`;
  }
  if (description.length > PR_DESCRIPTION_LIMIT) {
    throw new FactoryError('config', `A descrição da PR tem ${description.length} caracteres; o Azure DevOps aceita até ${PR_DESCRIPTION_LIMIT}.`, 'Resuma a descrição e deixe o detalhe no relatório anexado ao item.');
  }
  const strategy = args.merge === 'merge' ? 'noFastForward' : 'squash';
  const repo = await api.getRepo(cfg);
  const projectId = repo.project?.id;

  const existing = (await api.listPullRequests(cfg, repo.id, { source, target }))[0];
  let pr;
  let created = false;
  if (existing) {
    pr = await api.updatePullRequest(cfg, repo.id, existing.pullRequestId, { title, description });
    if (ids.length && projectId) await ensurePrLinks(cfg, ids, projectId, repo.id, existing.pullRequestId);
  } else {
    pr = await api.createPullRequest(cfg, repo.id, {
      sourceRefName: `refs/heads/${source}`,
      targetRefName: `refs/heads/${target}`,
      title,
      description,
      isDraft: Boolean(args.draft),
      workItemRefs: ids.map((id) => ({ id: String(id) })),
      labels: [{ name: 'factory' }],
    });
    created = true;
  }

  const prId = pr.pullRequestId ?? existing?.pullRequestId;
  if (!args['no-auto-complete'] && !args.draft) {
    const user = await api.me(cfg);
    await api.updatePullRequest(cfg, repo.id, prId, {
      autoCompleteSetBy: { id: user.id },
      completionOptions: {
        mergeStrategy: strategy,
        deleteSourceBranch: Boolean(args['delete-source']),
        // Sempre desligado: "completar itens linkados" ignora o estado pedido e leva o item ao
        // próximo da lista do Azure (Resolved ou Closed). Quem move é o `Validating #id` abaixo.
        transitionWorkItems: false,
        // O estado vai também na mensagem do merge, como na única combinação que funcionou no
        // board. Só a PR principal cita os itens: num back-merge o #id faria o item aparecer de
        // novo na próxima promoção.
        mergeCommitMessage: `${title}${onMerge && ids.length ? `\n\n${ids.map((id) => `${onMerge} #${id}`).join('\n')}` : ''}`,
      },
    });
  }
  if (args.run && args.run !== true) appendMark(cfg, toId(args.run, 'run'), 'delivered', { pr: prId, target });
  return { created, id: prId, url: prUrl(cfg, prId), source, target, mergeStrategy: strategy };
}

async function prStatus(cfg, args) {
  const prId = toId(required(args, 'id'));
  const repo = await api.getRepo(cfg);
  const pr = await api.getPullRequest(cfg, repo.id, prId);
  const evaluations = repo.project?.id ? await api.policyEvaluations(cfg, repo.project.id, prId) : [];
  const threads = await api.listThreads(cfg, repo.id, prId);
  const openThreads = threads.filter((t) => ['active', 'pending'].includes(t.status) && !t.isDeleted && (t.comments ?? []).some((c) => c.commentType === 'text'));
  return {
    id: prId,
    url: prUrl(cfg, prId),
    status: pr.status,
    mergeStatus: pr.mergeStatus,
    isDraft: pr.isDraft,
    autoComplete: Boolean(pr.autoCompleteSetBy),
    reviewers: (pr.reviewers ?? []).map((r) => ({ name: r.displayName, vote: r.vote })),
    policies: evaluations.map((e) => ({ policy: e.configuration?.type?.displayName, status: e.status })),
    openThreads: openThreads.length,
  };
}

async function prThreads(cfg, args) {
  const prId = toId(required(args, 'id'));
  const repo = await api.getRepo(cfg);
  const threads = await api.listThreads(cfg, repo.id, prId);
  const all = Boolean(args.all);
  return {
    threads: threads
      .filter((t) => !t.isDeleted && (t.comments ?? []).some((c) => c.commentType === 'text'))
      .filter((t) => all || ['active', 'pending'].includes(t.status))
      .map((t) => ({
        id: t.id,
        status: t.status,
        file: t.threadContext?.filePath ?? null,
        line: t.threadContext?.rightFileStart?.line ?? null,
        comments: (t.comments ?? [])
          .filter((c) => c.commentType === 'text')
          .map((c) => ({ id: c.id, author: c.author?.displayName, content: c.content })),
      })),
  };
}

async function prReply(cfg, args) {
  const prId = toId(required(args, 'id'));
  const threadId = toId(required(args, 'thread'), 'thread');
  const content = readFileArg(required(args, 'file')).trim();
  const repo = await api.getRepo(cfg);
  const thread = (await api.listThreads(cfg, repo.id, prId)).find((t) => t.id === threadId);
  if (!thread) throw new FactoryError('not_found', `A PR ${prId} não tem a thread ${threadId}.`);
  const already = (thread.comments ?? []).some((c) => String(c.content ?? '').trim() === content);
  if (!already) await api.replyThread(cfg, repo.id, prId, threadId, content);
  if (args.resolve && thread.status !== 'fixed') await api.setThreadStatus(cfg, repo.id, prId, threadId, 'fixed');
  return { replied: !already, resolved: Boolean(args.resolve) };
}

// ---------- branches ----------

async function branchEnsure(cfg, args) {
  const name = required(args, 'name');
  const repo = await api.getRepo(cfg);
  const existing = await api.getBranch(cfg, repo.id, name);
  if (existing) return { created: false, name, objectId: existing.objectId };
  const from = args.from && args.from !== true ? String(args.from) : String(repo.defaultBranch ?? 'refs/heads/main').replace('refs/heads/', '');
  const source = await api.getBranch(cfg, repo.id, from);
  if (!source) throw new FactoryError('not_found', `A branch de origem "${from}" não existe no repo.`);
  await api.createBranch(cfg, repo.id, name, source.objectId);
  return { created: true, name, from, objectId: source.objectId };
}

// ---------- setup ----------

const STATE_SPECS = {
  ready: { stateCategory: 'Proposed', color: 'b2b2b2' },
  running: { stateCategory: 'InProgress', color: '007acc' },
  review: { stateCategory: 'InProgress', color: 'ff9d00' },
  integrated: { stateCategory: 'InProgress', color: '5688e0' },
  qa: { stateCategory: 'InProgress', color: '773b93' },
};

const POLICY_NAMES = {
  reviewers: 'Minimum number of reviewers',
  workItems: 'Work item linking',
  comments: 'Comment requirements',
  build: 'Build',
};

async function fixedBranches(cfg, repo) {
  const main = String(repo.defaultBranch ?? 'refs/heads/main').replace('refs/heads/', '');
  return { main, qa: cfg.branches.qa, develop: cfg.branches.develop };
}

async function inspectStates(cfg) {
  const missing = {};
  for (const type of [cfg.types.feature, cfg.types.bug]) {
    const names = (await api.getTypeStates(cfg, type)).map((s) => s.name);
    const lacking = Object.keys(STATE_SPECS).filter((k) => !names.includes(cfg.states[k]));
    if (lacking.length) missing[type] = lacking;
  }
  return missing;
}

async function inspectPolicies(cfg, repo, branches) {
  const types = await api.policyTypes(cfg);
  const typeIds = Object.fromEntries(Object.entries(POLICY_NAMES).map(([k, name]) => [k, types.find((t) => t.displayName === name)?.id]));
  const wantedKinds = ['reviewers', 'workItems', 'comments', ...(cfg.buildDefinitionId ? ['build'] : [])];
  const missing = {};
  for (const name of Object.values(branches)) {
    const configs = await api.policyConfigurations(cfg, repo.id, `refs/heads/${name}`);
    const lacking = wantedKinds.filter((k) => typeIds[k] && !configs.some((c) => c.type?.id === typeIds[k] && c.isEnabled && !c.isDeleted));
    if (lacking.length) missing[name] = lacking;
  }
  return { typeIds, missing };
}

/** O time precisa ver os bugs no board junto com as histórias, com os mesmos estados. */
async function inspectTeam(cfg) {
  try {
    const settings = await api.teamSettings(cfg);
    return { name: cfg.team, bugsBehavior: settings?.bugsBehavior ?? null, ok: settings?.bugsBehavior === 'asRequirements' };
  } catch (err) {
    if (err instanceof FactoryError && err.code === 'not_found') {
      return { name: cfg.team, ok: false, error: `O time "${cfg.team}" não existe no projeto.`, fix: 'Grave o nome do time em .factory/project.json, em "ado": { "team": "<nome>" }.' };
    }
    throw err;
  }
}

/** Na pasta de trabalho, só o que é do projeto (estados e time); branches e policies vêm com --repo. */
async function setupCheck(cfg) {
  const result = { states: { missing: await inspectStates(cfg) }, team: await inspectTeam(cfg) };
  if (Object.keys(result.states.missing).length) {
    const processInfo = await inspectProcess(cfg);
    result.states.process = { name: processInfo.name, customizationType: processInfo.customizationType, sharedWith: processInfo.sharedWith };
  }
  if (cfg.repo) {
    const repo = await api.getRepo(cfg);
    const branches = await fixedBranches(cfg, repo);
    const missingBranches = [];
    for (const name of Object.values(branches)) {
      if (!(await api.getBranch(cfg, repo.id, name))) missingBranches.push(name);
    }
    result.branches = { fixed: branches, missing: missingBranches };
    result.policies = { missing: (await inspectPolicies(cfg, repo, branches)).missing };
  }
  result.manual = [
    'Repos > Settings, em cada repo: ligue "Commit mention linking" e "Commit mention work item resolution" (não há API pública estável para isso).',
    'Boards > colunas do time: cada estado numa coluna (Draft, Ready for Dev, In Progress, In Review, Integrated, In QA, Done, mais uma coluna para cada estado antigo que ainda tem itens). Estado sem coluna some do board.',
    'Boards > Backlogs > (níveis Stories e Features) > Configure team settings > Rules: deixe desmarcadas as três regras "Update parent status to ..." (a task de horas não pode mover o PRD).',
  ];
  return result;
}

function policySettings(kind, repoId, refName, cfg) {
  const scope = [{ repositoryId: repoId, refName, matchKind: 'Exact' }];
  if (kind === 'reviewers') {
    return {
      minimumApproverCount: 1,
      creatorVoteCounts: true,
      allowDownvotes: false,
      resetOnSourcePush: true,
      requireVoteOnLastIteration: true,
      scope,
    };
  }
  if (kind === 'build') {
    return { buildDefinitionId: Number(cfg.buildDefinitionId), queueOnSourceUpdateOnly: true, manualQueueOnly: false, displayName: 'factory: build', validDuration: 720, scope };
  }
  return { scope };
}

/** O processo do projeto e os outros projetos que o usam (estados novos valem para todos eles). */
async function inspectProcess(cfg) {
  const project = await api.getProject(cfg);
  const processId = project.capabilities?.processTemplate?.templateTypeId;
  if (!processId) throw new FactoryError('error', 'Não consegui descobrir o processo do projeto.');
  const info = await api.getProcess(cfg, processId, { projects: true });
  const sharedWith = (info.projects ?? [])
    .map((p) => p.name)
    .filter((name) => name && name.toLowerCase() !== String(cfg.project).toLowerCase())
    .sort();
  return { id: processId, name: info.name, customizationType: info.customizationType, sharedWith };
}

/**
 * `shared`: o admin decidiu que os estados valem para todos os projetos do processo. Sem isso, um
 * processo compartilhado é recusado, porque os estados apareceriam nos outros projetos.
 */
async function applyStates(cfg, { shared = false } = {}) {
  const missing = await inspectStates(cfg);
  if (!Object.keys(missing).length) return { applied: [], skipped: 'todos os estados já existem' };
  const processInfo = await inspectProcess(cfg);
  const processId = processInfo.id;
  if (processInfo.customizationType === 'system') {
    throw new FactoryError(
      'config',
      `O projeto usa o processo de sistema "${processInfo.name}", que não pode receber estados.`,
      'O admin da organização cria um processo herdado (base Agile) para o projeto e muda o projeto para ele; veja docs/ADMIN.md, seção 1.1.',
    );
  }
  // Estado novo num processo compartilhado aparece em todos os projetos que o usam.
  if (processInfo.sharedWith.length && !shared) {
    throw new FactoryError(
      'config',
      `O processo "${processInfo.name}" também é usado por ${processInfo.sharedWith.join(', ')}; os estados da factory apareceriam lá.`,
      'Quem decide é o admin da organização: estados para todos os projetos do processo (rode de novo com --shared) ou um processo próprio para este projeto (docs/ADMIN.md, seção 1).',
      { process: processInfo },
    );
  }
  const applied = [];
  const witList = await api.processWorkItemTypes(cfg, processId);
  for (const [witName, keys] of Object.entries(missing)) {
    let wit = witList.find((w) => w.name === witName);
    if (!wit) throw new FactoryError('config', `O processo não tem o tipo "${witName}".`);
    if (wit.customization === 'system') wit = await api.deriveWorkItemType(cfg, processId, wit);
    for (const key of keys) {
      await api.createProcessState(cfg, processId, wit.referenceName, { name: cfg.states[key], ...STATE_SPECS[key] });
      applied.push(`${witName}: ${cfg.states[key]}`);
    }
  }
  return { applied };
}

async function applyBranches(cfg, repo, branches) {
  const created = [];
  for (const name of [branches.qa, branches.develop]) {
    const result = await branchEnsure(cfg, { name, from: branches.main });
    if (result.created) created.push(name);
  }
  return { created };
}

async function applyPolicies(cfg, repo, branches) {
  const { typeIds, missing } = await inspectPolicies(cfg, repo, branches);
  const applied = [];
  for (const [branch, kinds] of Object.entries(missing)) {
    for (const kind of kinds) {
      await api.createPolicy(cfg, {
        isEnabled: true,
        isBlocking: true,
        type: { id: typeIds[kind] },
        settings: policySettings(kind, repo.id, `refs/heads/${branch}`, cfg),
      });
      applied.push(`${branch}: ${POLICY_NAMES[kind]}`);
    }
  }
  return { applied };
}

async function applyTeam(cfg) {
  const team = await inspectTeam(cfg);
  if (team.error) throw new FactoryError('config', team.error, team.fix);
  if (team.ok) return { changed: false, bugsBehavior: team.bugsBehavior };
  await api.updateTeamSettings(cfg, { bugsBehavior: 'asRequirements' });
  return { changed: true, bugsBehavior: 'asRequirements', before: team.bugsBehavior };
}

async function setupApply(cfg, args) {
  const projectSteps = ['states', 'team'];
  const only = args.only && args.only !== true ? String(args.only).split(',') : cfg.repo ? [...projectSteps, 'branches', 'policies'] : projectSteps;
  const repo = only.some((step) => !projectSteps.includes(step)) ? await api.getRepo(cfg) : null;
  const branches = repo ? await fixedBranches(cfg, repo) : null;
  const result = {};
  const failures = [];
  // Ordem: estados, time, branches e, por último, policies (depois delas nada entra sem PR).
  for (const step of ['states', 'team', 'branches', 'policies']) {
    if (!only.includes(step)) continue;
    try {
      if (step === 'states') result.states = await applyStates(cfg, { shared: Boolean(args.shared) });
      if (step === 'team') result.team = await applyTeam(cfg);
      if (step === 'branches') result.branches = await applyBranches(cfg, repo, branches);
      if (step === 'policies') result.policies = await applyPolicies(cfg, repo, branches);
    } catch (err) {
      failures.push({ step, error: err.message, fix: err.fix });
    }
  }
  if (failures.length) {
    const what = failures.map((f) => `${f.step}: ${f.error}`).join(' ');
    throw new FactoryError(failures[0].step === 'states' ? 'config' : 'error', `Parte do setup não foi aplicada. ${what}`, failures[0].fix, { result, failures });
  }
  return result;
}

// ---------- roteamento ----------

const COMMANDS = {
  doctor: { _: (_cfg, args) => doctor(args), noConfig: true },
  whoami: { _: async (cfg) => ({ user: await api.me(cfg) }) },
  repos: { _: (cfg, args) => reposList(cfg, args) },
  sprint: { current: sprintCurrent },
  wi: {
    sprint: wiSprint,
    task: wiTask,
    show: wiShow,
    create: wiCreate,
    update: wiUpdate,
    search: wiSearch,
    link: wiLink,
    deps: wiDeps,
    claim: wiClaim,
    release: wiRelease,
    state: wiState,
    comment: wiComment,
    attach: wiAttach,
  },
  pr: { create: prCreate, status: prStatus, threads: prThreads, reply: prReply },
  branch: { ensure: branchEnsure },
  setup: { check: setupCheck, apply: setupApply },
};

export async function dispatch(argv) {
  const args = parseArgs(argv);
  const [group, action] = args._;
  const entry = COMMANDS[group];
  if (!entry) {
    throw new FactoryError('config', `Comando desconhecido: "${group ?? ''}".`, 'Use: doctor, whoami, repos, sprint, wi, pr, branch ou setup.');
  }
  const repoOverride = args.repo && args.repo !== true ? String(args.repo) : null;
  if (entry._) {
    const cfg = entry.noConfig ? null : resolveConfig({ repoOverride });
    return entry._(cfg, args);
  }
  const handler = entry[action];
  if (!handler) {
    throw new FactoryError('config', `Ação desconhecida para "${group}": "${action ?? ''}".`, `Use: ${Object.keys(entry).join(', ')}.`);
  }
  return handler(resolveConfig({ repoOverride }), args);
}

if (isEntryPoint(import.meta.url)) run(() => dispatch(process.argv.slice(2)));
