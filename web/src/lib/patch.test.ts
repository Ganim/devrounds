import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePatch } from './patch.ts'

// Why: the task dialog's Mudanças shows a run's patch side by side. A side rebuilt off by a line puts every change on
// the wrong line with nothing on screen saying so, and a format-patch signature read as a removed line invents a
// change. Both are the parser's arithmetic.

test('each side keeps its line numbers, and what follows a hunk is not a change', () => {
  const patch = [
    'From 1 Mon Sep 17 00:00:00 2001',
    'Subject: [PATCH] change',
    '',
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -3,3 +3,3 @@ x',
    ' keep',
    '-old',
    '+new',
    '',
    'diff --git a/b.bin b/b.bin',
    'Binary files a/b.bin and b/b.bin differ',
    'diff --git a/old.ts b/new.ts',
    '@@ -0,0 +1 @@',
    '+added',
    '-- ',
    '2.47.0',
    '',
  ].join('\n')
  const [a, bin, moved] = parsePatch(patch)
  assert.deepEqual(a.original.split('\n'), ['', '', 'keep', 'old', ''])
  assert.deepEqual(a.modified.split('\n'), ['', '', 'keep', 'new', ''])
  assert.equal(bin.binary, true)
  assert.deepEqual([moved.path, moved.previousPath, moved.original, moved.modified], ['new.ts', 'old.ts', '', 'added'])
})

test("a pull request file's hunks alone take the path given", () => {
  const [only] = parsePatch('@@ -1,2 +1,2 @@\n-a\n+b\n c', 'x.md')
  assert.deepEqual([only.path, only.original, only.modified], ['x.md', 'a\nc', 'b\nc'])
})
