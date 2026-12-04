import { execFileSync } from "node:child_process";
if (process.platform !== "win32") { process.stderr.write("Windows only\n"); process.exit(2); }
const path = process.argv[2];
if (!path) { process.stderr.write("Usage: node scripts/verify-session-acl.mjs <session-file-or-directory>\n"); process.exit(2); }
const account = process.env.USERDOMAIN && process.env.USERNAME ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`.toLowerCase() : undefined;
if (!account) { process.stderr.write("USERNAME unavailable\n"); process.exit(2); }
const output = execFileSync("icacls.exe", [path], {encoding:"utf8"});
const entries = output.split(/\r?\n/).filter(line => /:\([^)]*\)/.test(line));
const valid = entries.length === 1 && entries[0].toLowerCase().includes(`${account}:`) && !/\(I\)/.test(entries[0]);
process.stdout.write(valid ? "ACL_OK\n" : "ACL_NOT_EXCLUSIVE\n");
process.exit(valid ? 0 : 1);
