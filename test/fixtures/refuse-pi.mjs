#!/usr/bin/env node
// Last-resort static-suite fence: individual runner checks must install their own fake pi.
console.error("offline check refuses real pi execution; install an explicit fixture on PATH");
process.exitCode = 1;
