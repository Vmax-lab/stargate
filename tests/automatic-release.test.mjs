import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const workflow = await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
const script = workflow.match(
  /- name: Prepare deployment and node change range[\s\S]*?script: \|\n([\s\S]*?)\n      - uses: actions\/setup-node/,
)[1].replace(/^ {12}/gm, '');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const prepare = new AsyncFunction('github', 'context', 'core', 'require', 'process', 'setTimeout', script);
const revision = 'a'.repeat(40);
const otherRevision = 'b'.repeat(40);
const repo = {owner: 'fixture', repo: 'stargate'};
const workflows = {'ci.yml': 10, 'gray.yml': 20};

function workflowRun(workflowId, values = {}) {
  return {
    id: workflows[workflowId],
    run_attempt: 1,
    head_sha: revision,
    head_branch: 'main',
    head_repository: {full_name: 'fixture/stargate'},
    status: 'completed',
    conclusion: 'success',
    ...values,
  };
}

function fixture(trigger = 'gray') {
  const runId = trigger === 'CI' ? workflows['ci.yml'] : workflows['gray.yml'];
  const state = {
    outputs: {},
    created: [],
    written: [],
    checks: [],
    notices: [],
    delays: [],
    statusWrites: [],
    main: revision,
    attempts: [],
    statuses: [],
    workflowRuns: workflowId => [workflowRun(workflowId)],
    scope: {deploy: true, portalChanged: true, nodesChanged: false},
    context: {eventName: 'workflow_run', repo, runId: 100, serverUrl: 'https://github.example.test',
      payload: {workflow_run: {name: trigger, id: runId, run_attempt: 1, head_sha: revision}}},
  };
  const permit = request => {
    assert.equal(request.owner, repo.owner);
    assert.equal(request.repo, repo.repo);
  };
  const mockRepos = {
    getBranch: async query => {
      permit(query);
      assert.equal(query.branch, 'main');
      return {data: {commit: {sha: state.main}}};
    },
    listDeployments() {},
    listDeploymentStatuses: async () => ({data: state.statuses}),
    createDeployment: async request => {
      permit(request);
      state.created.push(request);
      return {data: {id: 123}};
    },
    createDeploymentStatus: async request => {
      permit(request);
      state.statusWrites.push(request);
    },
  };
  const github = {
    rest: {
      repos: mockRepos,
      actions: {
        async listWorkflowRuns(query) {
          permit(query);
          assert.equal(query.head_sha, revision);
          assert.equal(query.branch, 'main');
          assert.equal(query.event, 'push');
          state.checks.push(query.workflow_id);
          return {data: {workflow_runs: state.workflowRuns(query.workflow_id)}};
        },
      },
    },
    paginate: {
      async *iterator(endpoint, query) {
        assert.equal(endpoint, mockRepos.listDeployments);
        permit(query);
        assert.equal(query.environment, 'production');
        if (query.sha) {
          assert.equal(query.sha, revision);
          yield {data: [{id: 1, sha: revision}]}; // The Actions environment record has no STARGATE payload.
          yield {data: state.attempts};
        } else {
          yield {data: []};
        }
      },
    },
  };
  const core = {
    info: message => state.notices.push(message),
    setOutput: (key, value) => { state.outputs[key] = value; },
  };
  const files = {
    mkdirSync() {},
    writeFileSync: (path, contents) => state.written.push([path, JSON.parse(contents)]),
  };
  function require(name) {
    if (name === 'node:fs') return files;
    assert.equal(name, 'node:child_process');
    return {execFileSync: () => JSON.stringify(state.scope)};
  }
  const process = {env: {STARGATE_RELEASE_REVISION: revision, DEPLOY_INITIAL_SHA: otherRevision}};
  const immediateTimer = (callback, delay) => {
    state.delays.push(delay);
    callback();
  };
  state.run = () => prepare(github, state.context, core, require, process, immediateTimer);
  return state;
}

test('production accepts both successful main workflows regardless of which finished last', async () => {
  for (const trigger of ['CI', 'gray']) {
    const state = fixture(trigger);
    await state.run();
    assert.deepEqual(state.checks, ['ci.yml', 'gray.yml']);
    assert.equal(state.created.length, 1);
    assert.equal(state.created[0].ref, revision);
    assert.equal(state.statusWrites[0].state, 'in_progress');
    assert.deepEqual(state.outputs, {id: 123, nodes: false, portal: true, deploy: true});
  }
  assert.match(workflow, /workflows: \[CI, gray\]/);
  assert.match(workflow, /workflow_run\.event == 'push'/);
});

test('a deploy rerun rechecks the current results even if the first attempt saw two successes', async () => {
  for (const conclusion of ['failure', null]) {
    const state = fixture();
    await state.run();
    state.workflowRuns = name => name === 'ci.yml' ? [
      workflowRun(name, {run_attempt: 2, status: conclusion ? 'completed' : 'in_progress', conclusion}),
      workflowRun(name),
    ] : [workflowRun(name)];

    await state.run();
    assert.ok(state.checks.filter(name => name === 'ci.yml').length >= 2);
    assert.equal(state.created.length, 1);
    assert.match(state.notices.at(-1), conclusion ? /未通过/ : /仍在运行/);
  }
  assert.doesNotMatch(workflow, /needs\.automatic-gate/);
});

test('a prior STARGATE deployment record prevents a duplicate automatic deployment', async () => {
  for (const statuses of [
    [{state: 'success'}],
    [{state: 'inactive'}, {state: 'success'}],
    [{state: 'failure'}],
    [{state: 'in_progress'}],
    [],
  ]) {
    const state = fixture();
    state.attempts = [{id: 11, sha: revision, payload: {stargate: true}}];
    state.statuses = statuses;

    if (['success', 'inactive'].includes(statuses[0]?.state)) {
      await state.run();
      assert.match(state.notices.at(-1), /已经成功发布/);
    } else {
      await assert.rejects(state.run(), statuses[0]?.state === 'failure' ? /已有发布尝试且失败/ : /已有发布尝试且状态未知/);
    }
    assert.deepEqual(state.created, []);
    assert.deepEqual(state.statusWrites, []);
  }
});

test('a commit that is no longer main is skipped by automation and remains eligible for manual use', async () => {
  const state = fixture('CI');
  state.main = otherRevision;
  await state.run();
  assert.deepEqual(state.created, []);
  assert.match(state.notices.at(-1), /main 已更新/);

  state.context.eventName = 'workflow_dispatch';
  state.context.payload.inputs = {revision, all_nodes: true};
  state.attempts = [{id: 11, sha: revision, payload: {stargate: true}}];
  state.statuses = [{state: 'failure'}];
  state.scope = {deploy: false, portalChanged: false, nodesChanged: false};
  await state.run();
  assert.equal(state.created.length, 1);
  assert.equal(state.created[0].ref, revision);
  assert.equal(state.outputs.nodes, true);
});

test('the gate retries transient reads and short-lived listing gaps before publishing', async () => {
  const state = fixture('CI');
  state.context.payload.workflow_run.run_attempt = 2;
  let checks = 0;
  state.workflowRuns = name => {
    if (name === 'gray.yml') return [workflowRun(name)];
    checks += 1;
    if (checks === 1) throw Object.assign(new Error('temporary error'), {status: 503});
    if (checks === 2) return [workflowRun(name, {run_attempt: 2, status: 'in_progress', conclusion: null})];
    return [workflowRun(name, {run_attempt: 2})];
  };

  await state.run();
  assert.equal(checks, 3);
  assert.deepEqual(state.delays, [3000, 6000]);
  assert.equal(state.created.length, 1);
});

test('the gate distinguishes pending, failed, and unavailable check evidence', async () => {
  const pending = fixture();
  pending.workflowRuns = name => name === 'ci.yml'
    ? [workflowRun(name, {status: 'queued', conclusion: null})] : [workflowRun(name)];
  await pending.run();
  assert.match(pending.notices.at(-1), /仍在运行/);
  assert.deepEqual(pending.delays, []);
  assert.equal(pending.created.length, 0);

  const failed = fixture();
  failed.workflowRuns = name => name === 'ci.yml' ? [workflowRun(name, {conclusion: 'failure'})] : [workflowRun(name)];
  await failed.run();
  assert.match(failed.notices.at(-1), /未通过/);
  assert.deepEqual(failed.delays, []);
  assert.equal(failed.created.length, 0);

  for (const fault of ['missing', 'API']) {
    const unknown = fixture();
    unknown.workflowRuns = name => {
      if (name === 'gray.yml') return [workflowRun(name)];
      if (fault === 'API') throw Object.assign(new Error('temporary error'), {status: 503});
      return [];
    };
    await assert.rejects(unknown.run(), /main 检查状态未知/);
    assert.deepEqual(unknown.delays, [3000, 6000]);
    assert.equal(unknown.created.length, 0);
  }
});
