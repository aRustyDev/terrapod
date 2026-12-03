import assert from "node:assert/strict";
import {lstat, mkdir, realpath, rm} from "node:fs/promises";
import {basename, join, resolve} from "node:path";

async function privateDirectory(path) {
  const info=await lstat(path);
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), "Upload fixture must be a real directory");
  assert.equal(info.mode & 0o077,0,"Upload fixture must be private");
  if (typeof process.getuid === "function") assert.equal(info.uid,process.getuid(),"Upload fixture owner differs");
  return info;
}
async function fixturePath(path,prefix) {
  assert.match(prefix ?? "",/^terrapod-qual-[a-f0-9]{8,20}$/);
  const expected=`/private/tmp/${prefix}-fixture`;
  assert.equal(resolve(path),expected,"Upload root is outside the isolated fixture");
  await privateDirectory(expected);
  assert.equal(await realpath(expected),join(await realpath("/private/tmp"),basename(expected)),"Upload fixture resolves elsewhere");
  return expected;
}

// Exclusive creation fails rather than deleting a leftover or concurrent root.
export async function createUploadFixtureRoot(fixture,prefix) {
  const parent=await fixturePath(fixture,prefix), root=join(parent,"upload-work");
  await mkdir(root,{mode:0o700});
  const info=await privateDirectory(root);
  return {path:root,dev:info.dev,ino:info.ino};
}
export async function validateUploadFixtureRoot(root,prefix) {
  const parent=await fixturePath(`/private/tmp/${prefix}-fixture`,prefix);
  assert.equal(resolve(root),join(parent,"upload-work"),"Unexpected upload work directory");
  await privateDirectory(root);
  assert.equal(await realpath(root),join(await realpath(parent),"upload-work"),"Upload work directory resolves elsewhere");
  return root;
}
export async function removeUploadFixtureRoot(fixture,prefix,owned) {
  const parent=await fixturePath(fixture,prefix);
  assert.equal(owned.path,join(parent,"upload-work"));
  const info=await privateDirectory(owned.path);
  assert.equal(info.dev,owned.dev,"Upload directory device changed");
  assert.equal(info.ino,owned.ino,"Upload directory identity changed");
  await rm(owned.path,{recursive:true,force:false});
}
