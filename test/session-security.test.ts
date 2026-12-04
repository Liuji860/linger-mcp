import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, writeFile, symlink, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {SessionStore} from "../src/session-store.js";

test("session store rejects non-files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "linger-session-nonfile-"));
  try { assert.equal(await new SessionStore(dir).load("http://localhost:3000"), null); } finally { await rm(dir,{recursive:true,force:true}); }
});

test("session store rejects symlinks", async t => {
  const dir = await mkdtemp(join(tmpdir(), "linger-session-security-"));
  try {
    const target = join(dir, "target"); const link = join(dir, "link");
    await writeFile(target, JSON.stringify({baseUrl:"http://localhost:3000",cookie:"teamhub_session=abc",expiresAt:"2099-01-01T00:00:00Z"}));
    try { await symlink(target,link,"file"); }
    catch (err) { if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") { t.skip("Windows lacks symlink creation privilege (EPERM)"); return; } throw err; }
    assert.equal(await new SessionStore(link).load("http://localhost:3000"), null);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("Windows session file ACL prerequisite is verifiable", {skip:process.platform !== "win32" ? "Windows icacls only" : false}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "linger-acl-test-"));
  try {
    const file = join(dir,"session.json"); await writeFile(file,"{}");
    const account = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
    execFileSync("icacls.exe",[file,"/inheritance:r","/grant:r",`${account}:(F)`],{stdio:"ignore"});
    const output = execFileSync("icacls.exe",[file],{encoding:"utf8"});
    assert.match(output, /\(F\)/);
    assert.ok(output.toLowerCase().includes((process.env.USERNAME ?? "").toLowerCase()));
    assert.doesNotMatch(output, /\(I\)/);
    assert.equal(output.split(/\r?\n/).filter(line=>/\([FMRWX][^)]*\)/.test(line)).length,1);
    assert.equal(execFileSync(process.execPath,["scripts/verify-session-acl.mjs",file],{encoding:"utf8"}).trim(), "ACL_OK");
  } finally { await rm(dir,{recursive:true,force:true}); }
});
