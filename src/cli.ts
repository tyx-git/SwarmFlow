#!/usr/bin/env node
import { Command } from 'commander';

declare const __SF_VERSION__: string;

const version = typeof __SF_VERSION__ === 'string' ? __SF_VERSION__ : '0.0.0-dev';

const program = new Command();

program
  .name('sf')
  .description('SwarmFlow — 多智能体 AI 编码助手')
  .version(version, '-V, --version')
  .showHelpAfterError();

if (process.argv.length <= 2) {
  program.outputHelp();
  process.exit(0);
}

program.parse(process.argv);
