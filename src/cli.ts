#!/usr/bin/env node
import { Command } from 'commander';
import { VERSION }  from './env.js';
import { initLogging, installProcessHandlers } from './logging/index.js';
import { loadGlobalSettings } from './settings/io.js';

// 在解析命令之前武装日志与崩溃处理，让初始化阶段的失败也能落盘。
initLogging(loadGlobalSettings());
installProcessHandlers();

const program = new Command();

program
  .name('sf')
  .description('SwarmFlow Coding Assistant')
  .version(VERSION, '-V, --version')
  .showHelpAfterError();

if (process.argv.length <= 2) {
  program.outputHelp();
  process.exit(0);
}

program.parse(process.argv);
