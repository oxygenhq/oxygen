// Runs against the compiled build (npm run compile), with Node's built-in test runner:
//   node --test test/agentRunFixes.test.js
// Covers fixes found by running Oxygen from coding agents: flag parsing, the default session,
// parameter files (-p, --pm, case files in suites) and iterations in the agent report.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs } = require('../build/cli/args');
const { pickDefaultSession } = require('../build/session/registry');
const cliutil = require('../build/lib/cli-util');
const oxutil = require('../build/lib/util');
const AgentReporter = require('../build/ox_reporters/reporter-agent').default;

const tmpDir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ox-agent-fixes-')));

test('a flag before the URL does not swallow it', () => {
    const argv = parseArgs(['session', 'start', '--headless', 'https://example.com']);
    assert.strictEqual(argv.headless, true);
    assert.deepStrictEqual(argv._, ['session', 'start', 'https://example.com']);

    const click = parseArgs(['web', 'click', '--json', 'id=x']);
    assert.strictEqual(click.json, true);
    assert.deepStrictEqual(click._, ['web', 'click', 'id=x']);
});

test('options with a value still take one', () => {
    const argv = parseArgs(['cases/a.js', '--pm=all', '-p', 'a.csv', '--session=abc', '--headless=false']);
    assert.strictEqual(argv.pm, 'all');
    assert.strictEqual(argv.p, 'a.csv');
    assert.strictEqual(argv.session, 'abc');
    assert.strictEqual(argv.headless, false);
    // options whose absence means "default" must stay absent
    assert.strictEqual(argv.autowd, undefined);
});

test('the default session is the newest one started from this folder', () => {
    const root = tmpDir();
    const projectA = path.join(root, 'a');
    const projectB = path.join(root, 'b');
    fs.mkdirSync(path.join(projectA, 'cases'), { recursive: true });
    fs.mkdirSync(projectB);
    // newest first, as listSessions returns them
    const sessions = [
        { id: 'b2', cwd: projectB },
        { id: 'a2', cwd: projectA },
        { id: 'a1', cwd: projectA },
    ];
    assert.strictEqual(pickDefaultSession(sessions, projectA).id, 'a2');
    assert.strictEqual(pickDefaultSession(sessions, path.join(projectA, 'cases')).id, 'a2');
    assert.strictEqual(pickDefaultSession(sessions, projectB).id, 'b2');
});

test('a lone session is used from anywhere; several from elsewhere must be named', () => {
    const root = tmpDir();
    assert.strictEqual(pickDefaultSession([{ id: 'x', cwd: path.join(root, 'other') }], root).id, 'x');
    assert.throws(
        () => pickDefaultSession([{ id: 'x', cwd: path.join(root, 'o1') }, { id: 'y', cwd: path.join(root, 'o2') }], root),
        /--session=<id>/
    );
});

test('-p is relative to the current folder, falling back to the script folder', () => {
    const root = tmpDir();
    fs.mkdirSync(path.join(root, 'cases'));
    fs.writeFileSync(path.join(root, 'cases', 'a.csv'), 'x\n1\n');
    const scriptDir = path.join(root, 'cases');
    assert.strictEqual(oxutil.resolveParameterFile('cases/a.csv', scriptDir, root), path.join(root, 'cases', 'a.csv'));
    // the old form, relative to the script, still works
    assert.strictEqual(oxutil.resolveParameterFile('a.csv', scriptDir, root), path.join(root, 'cases', 'a.csv'));
    // neither exists: the error names the path the user meant
    assert.strictEqual(oxutil.resolveParameterFile('nope.csv', scriptDir, root), path.join(root, 'nope.csv'));
});

test('--pm without -p sets the mode and keeps the file from the config', () => {
    const argv = parseArgs(['cases/a.js', '--pm=all']);
    assert.deepStrictEqual(cliutil.getCommandLineOptions(argv).parameters, { mode: 'all' });
    const both = cliutil.getCommandLineOptions(parseArgs(['cases/a.js', '-p', 'a.csv']));
    assert.deepStrictEqual(both.parameters, { file: 'a.csv' });

    const config = cliutil.getConfigurations(null, argv);
    assert.deepStrictEqual(config.parameters, { file: null, mode: 'all' });
});

test('a suite pairs each case with its own parameter file', async () => {
    const root = tmpDir();
    fs.mkdirSync(path.join(root, 'cases'));
    fs.writeFileSync(path.join(root, 'cases', 'cart.js'), 'log.info("${roast}");\n');
    fs.writeFileSync(path.join(root, 'cases', 'cart.csv'), 'roast,bags\nvelvet,2\nharbor,1\ncloud,3\n');
    fs.writeFileSync(path.join(root, 'cases', 'plain.js'), 'log.info("x");\n');
    const suiteDef = { name: 'smoke', cases: [{ path: 'cases/cart.js' }, { path: 'cases/plain.js' }] };

    const all = await oxutil.generateTestSuiteFromJson(suiteDef, { target: { cwd: root }, parameters: { mode: 'all' } });
    assert.ok(all.cases[0].paramManager, 'cart.js gets cart.csv');
    assert.strictEqual(all.cases[0].iterationCount, 3);
    assert.strictEqual(all.cases[1].paramManager, null);
    assert.strictEqual(all.cases[1].iterationCount, 1);

    const seq = await oxutil.generateTestSuiteFromJson(suiteDef, { target: { cwd: root }, parameters: { mode: 'seq' } });
    assert.ok(seq.cases[0].paramManager);
    assert.strictEqual(seq.cases[0].iterationCount, 1);
});

test('the agent report says which row each iteration ran with', () => {
    const reporter = new AgentReporter({});
    const caseResult = (iterationNum, params, status) => ({
        name: 'cart', status, iterationNum, context: { params }, steps: [], duration: 1,
        failure: status === 'failed' ? { type: 'ASSERT_ERROR', message: 'Expected "$15". Got "$30"' } : undefined,
    });
    const results = [{
        duration: 3,
        suites: [
            { name: 'cart', iterationNum: 1, cases: [caseResult(1, { roast: 'velvet' }, 'passed')] },
            { name: 'cart', iterationNum: 2, cases: [caseResult(1, { roast: 'harbor' }, 'failed')] },
        ],
    }, {
        duration: 1,
        suites: [{ name: 'plain', iterationNum: 1, cases: [{ name: 'plain', status: 'passed', iterationNum: 1, steps: [] }] }],
    }];
    const report = reporter.buildReport(results, tmpDir());
    assert.deepStrictEqual(report.cases.map(c => [c.iteration, c.parameters && c.parameters.roast]),
        [[1, 'velvet'], [2, 'harbor'], [undefined, undefined]]);
    assert.strictEqual(report.failures[0].iteration, 2);
    assert.deepStrictEqual(report.failures[0].parameters, { roast: 'harbor' });
});
