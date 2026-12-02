/*
 * Copyright (C) 2015-present CloudBeat Limited
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import { getModuleNames } from './args';
import { getModule, getCommand, formatSignature } from './catalog';

export function printUsage() {
    console.log(`Usage: oxygen [OPTIONS]... FILE
       oxygen <verb> [ARGS]...

Run tests:
  oxygen FILE                  Run a test script (.js), a project folder, or an
                               oxygen.conf.js file.

Interactive session:
  oxygen session start [URL]   Start a browser session and print its id.
  oxygen session list          List live sessions; * marks the one commands from this
                               folder use by default.
  oxygen session steps         Show every command executed in the session.
  oxygen session record start  Record what the user does by hand in the session's
                               (visible) browser: clicks, typing, selections, Enter.
  oxygen session record status List the actions recorded so far.
  oxygen session record stop   Stop recording. "session save" writes recorded actions
                               out together with the commands sent from the CLI.
  oxygen session save FILE     Write the session's commands out as an Oxygen test.
                               Refs become durable locators, exploration-only commands
                               are dropped, and failed commands are skipped unless
                               --includeFailed is passed.
  oxygen session close [ID]    Close a session (--all closes every one).

  oxygen po                    List the project's page objects (oxygen.po.js).
  oxygen po <name> [ARGS]...   Call one of them, or read a value from it. The session
                               loads the project's page object file, so a walkthrough
                               can take the same path a test takes:
                                 oxygen po Login po:GeneralCust.custNo1 secret:GeneralCust.pwd1

  Arguments may reference the project instead of carrying a literal. These are
  resolved inside the session, not by the shell:
      po:PATH                Value from the page object file, e.g. po:GeneralCust.email1
      secret:PATH            Encrypted page object value, decrypted in the session and
                             never printed - steps show it as ENCRYPTED, exactly as in
                             a test run.
      env:NAME               Value from the environment, e.g. env:url

  oxygen <module> <command> [ARGS]...
                               Run a single command against the live session. The form
                               mirrors the script API: web.click('id=x') is typed as
                               oxygen web click "id=x".
                               Modules: ${getModuleNames().join(', ')}

  oxygen web snapshot          List every actionable element on the page with its role,
                               name, a ref to act on now, and a durable locator to put
                               in a test. Narrow a large page with
                               '{"viewportOnly":true}' or '{"maxElements":500}'.
                               Refs are valid until the next snapshot and must never be
                               written into a test file.

Project:
  oxygen init [DIR]            Scaffold a new Oxygen project.
  oxygen skills install        Install the bundled agent guidance into this project, in
                               each assistant's own format: .claude/skills and
                               .claude/commands for Claude Code, .github/instructions and
                               .github/prompts for Copilot, .kiro/skills and
                               .kiro/steering for Kiro, and AGENTS.md for anything
                               else. Narrow it with --agent=claude|copilot|kiro|agents, or
                               --user for ~/.claude. Existing AGENTS.md and
                               copilot-instructions.md files are appended to, never
                               replaced. The guidance documents this CLI's own flags, so
                               install it from the version of Oxygen you are running and
                               reinstall after upgrading. "oxygen skills list" shows it.
                               For a whole team, install the plugin instead - it adds
                               the same skills plus /oxygen: commands:
                                 /plugin marketplace add oxygenhq/oxygen
                                 /plugin install oxygen
  oxygen help                  Display this information.

Arguments are typed from each command's documented signature, so numbers, booleans and
objects can be written plainly - and a numeric-looking string stays a string:
  oxygen web click "id=x" 5000
  oxygen web snapshot '{"viewportOnly":true}'
  oxygen web type "id=zip" "90210"        <- stays the string "90210"
Prefix an argument with "json:" to force it to be read as a JSON literal.

  oxygen <module>              List a module's commands.
  oxygen <module> <command> --help
                               Show a command's arguments and what it returns.

General options:
  -d, --delay=SECONDS        Delay between each command in seconds.
      --rf={html|pdf|xml|excel|junit|json|agent}
                             Reports file format. Default is html. Several may be
                             given, comma separated.
                             "agent" writes agent-report.json: the verdict and, for
                             each failure, the error, the script line, the steps
                             leading up to it, and the page snapshot copied in
                             alongside. A passing run is a few hundred bytes.
      --ro=PATH              Output path for report file. If specified, the report
                             will overwrite any previous reports.
  -i, --iter=COUNT           Number of times to run the test. Default is 1.
  -p, --param=FILE           Parameters file. If not specified an attempt will
                             be made to load parameters from a file named same
                             as the test script, located in the same directory,
                             and having extension - xlsx, xls, csv, or txt.
      --pm={seq|random|all}  Order in which to read the parameters - sequential,
                             random, all. Default is seq.
                             In 'seq' and 'random' modes test will run exact number
                             of times specified with the -i option.
                             In 'all' mode, all available parameters will be read
                             sequentially. This option is mutually exclusive with
                             -i option.
      --dbgport=PORT         Debugger port.
      --wsport=PORT          WebSocket events reporter port.
      --suites               Filter out suites by name
      --env=NAME             Environment to use. Default is 'default'.
      --continueOnError={true|false}
                             Keep running a case after a command fails, so one run
                             reports every broken step instead of stopping at the
                             first. Useful when an application change has broken a
                             script in several places and each run would otherwise
                             surface one of them. Later steps may fail as a
                             consequence of an earlier one - read the failures in
                             order. Default is false. Pair it with --timeout: every
                             broken locator waits the full element timeout, so the
                             60s default makes such a run very slow.
      --stopSuiteOnCaseFailure={true|false}
                             Stop the suite once a case fails, instead of running
                             the remaining cases. Suite-level, and independent of
                             --continueOnError above, which governs steps within a
                             single case. Default is false.
      --timeout=SECONDS      How long commands wait for elements. Default is 60.
  -h, --help                 Display this information and exit.
  -v, --version              Display version information and exit.

Session options:
      --session=ID           Target a specific session. Default: the newest session
                             started from this folder (or a folder above it); a lone
                             session is used from anywhere. Name the id whenever
                             several people or agents may have sessions open.
      --json                 Machine-readable output. Does not affect how command
                             arguments are parsed - use the "json:" prefix for that.
      --out=FILE             Write the command's return value to FILE instead of
                             printing it. An image file name (.png, .jpg) decodes a
                             base64 value, so a screenshot is saved as a picture:
                               oxygen web takeScreenshot --out=shots/step-01.png
      --idleTimeout=SECONDS  Shut the session down after this much inactivity.
                             Default is 1800 (30 minutes).
      --timeout=SECONDS      How long commands wait for elements. Default is 10 in a
                             session, against 60 in a test run - a mistyped locator
                             should not hang a prompt for a minute. Change it mid-session
                             with: oxygen web setTimeout json:60000

Web test options:
  -b, --browser={chrome|ie|safari|firefox}  Browser name. Default is chrome.
  -s, --server=SERVER_URL    Selenium hub URL. Default is http://localhost:4444/wd/hub.
      --reopen={true|false}  Reopen browser on each iteration. Default is false.
      --headless             Run the browser with no window. A visible browser takes
                             keyboard focus every time it opens, which makes the machine
                             unusable while a suite or an agent loop runs. Works for
                             "oxygen session start" too.
      --autowd={true|false}  Start a matching browser driver automatically instead of
                             connecting to a Selenium hub. Overrides autoStartWebDriver
                             in oxygen.conf.js; projects written before that option
                             existed need this flag to run without a hub.
      --wdcache=<path>       Directory to download and cache auto-started browser
                             drivers in. Defaults to a per-user cache directory; set
                             this when the user profile is not writable. Can also be
                             given as the OXYGEN_CACHE_DIR environment variable.
      --wdpath=<path>        Preinstalled ChromeDriver to use with --autowd instead of
                             downloading one: the binary itself, or a folder holding
                             one or more (the one matching Chrome is picked). Needed
                             on machines without internet access. Can also be set as
                             webDriverPath in oxygen.conf.js or OXYGEN_CHROMEDRIVER_PATH.

Mobile test options:
    -s, --server=SERVER_URL  Appium server URL. Default is http://localhost:4723.`);
}

/*
 * `oxygen web` with no command: what this module can do.
 */
export function printModuleHelp(moduleName) {
    const mod = getModule(moduleName);
    if (!mod) {
        console.error(`No catalogue entry for module "${moduleName}". Run "npm run catalog" to generate it.`);
        console.error(`Usage: oxygen ${moduleName} <command> [args...]`);
        return 1;
    }
    if (mod.description) {
        console.log(`${moduleName} - ${mod.description}`);
        console.log('');
    }
    const names = Object.keys(mod.commands).sort();
    const width = Math.max(...names.map((n) => n.length));
    for (const name of names) {
        const command = mod.commands[name];
        const marker = command.agentVisible === false ? ' ' : ' ';
        console.log(`  ${marker}${name.padEnd(width)}  ${command.summary || ''}`);
    }
    console.log(`\n${names.length} commands. For one command's arguments: oxygen ${moduleName} <command> --help`);
    return 0;
}

/*
 * `oxygen web click --help`: the signature, straight from the JSDoc the implementation
 * carries, so it cannot describe a command the code no longer has.
 */
export function printCommandHelp(moduleName, commandName) {
    const command = getCommand(moduleName, commandName);
    if (!command) {
        const mod = getModule(moduleName);
        console.error(`Unknown command: "${moduleName}.${commandName}".`);
        if (mod) {
            console.error(`Run "oxygen ${moduleName}" to list the ${Object.keys(mod.commands).length} commands it has.`);
        }
        return 1;
    }

    console.log(formatSignature(moduleName, command));
    if (command.summary) {
        console.log(`\n  ${command.summary}`);
    }
    if (command.description) {
        console.log(`  ${command.description}`);
    }
    if (command.deprecated) {
        console.log(`\n  DEPRECATED: ${command.deprecated === true ? 'do not use in new tests' : command.deprecated}`);
    }

    if (command.params.length) {
        console.log('\nArguments:');
        for (const param of command.params) {
            const type = (param.schema && param.schema.type) || 'any';
            const required = param.required ? '' : ' (optional)';
            console.log(`  ${param.name} <${type}>${required}`);
            if (param.description) {
                console.log(`      ${param.description}`);
            }
            const properties = param.schema && param.schema.properties;
            if (properties) {
                for (const key of Object.keys(properties)) {
                    console.log(`      .${key} <${properties[key].type || 'any'}> ${properties[key].description || ''}`);
                }
            }
        }
    }

    if (command.returns && command.returns.schema && command.returns.schema.type) {
        console.log(`\nReturns: ${command.returns.schema.type}${command.returns.description ? ' - ' + command.returns.description : ''}`);
    }

    console.log(`\nRun it against the live session:\n  oxygen ${moduleName} ${commandName}${command.params.map((p) => ' <' + p.name + '>').join('')}`);
    return 0;
}
