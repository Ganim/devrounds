import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DevRoundsError } from '../errors/error.ts'
import { checkRunFiles, MAX_FILES_BYTES } from './files.ts'

const file = (path: string, content = 'x') => ({ path, content_b64: Buffer.from(content).toString('base64') })
const refused = (path: string) => (err: unknown) =>
  err instanceof DevRoundsError && err.code === 'DR101' && String(err.data.path) === path

test('run file paths stay below in/, and duplicates, bad base64 and oversize are refused DR101', () => {
  assert.deepEqual(checkRunFiles([file('input/params.json', 'hi')]), [
    { path: 'input/params.json', content: Buffer.from('hi') },
  ])
  for (const path of ['../x', 'a//b', 'a\\b', 'C:x', 'a/', '/a', 'a.', 'CON.txt', 'dir/nul', 'a:b', ''])
    assert.throws(() => checkRunFiles([file(path)]), refused('/files/0/path'), path)
  assert.throws(() => checkRunFiles([file('A.txt'), file('a.TXT')]), refused('/files/1/path'))
  assert.throws(() => checkRunFiles([{ path: 'a', content_b64: 'not base64!' }]), refused('/files/0/content_b64'))
  assert.throws(() => checkRunFiles([file('a', 'x'.repeat(MAX_FILES_BYTES + 1))]), refused('/files'))
})
