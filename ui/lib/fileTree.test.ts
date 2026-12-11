import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allFolders, childFolders, filesIn, folderContents, folderName, joinFolder, parentFolder, uploadFolder } from './fileTree.ts';

const files = [
  { id: 1, folder: '', original_name: 'readme.md' },
  { id: 2, folder: 'Research/Leads', original_name: 'b.md' },
  { id: 3, folder: 'research/leads', original_name: 'A.md' },
  { id: 4, folder: 'Archive', original_name: 'old.txt' },
];

test('joins and splits folder paths', () => {
  assert.equal(joinFolder('', 'a', '/b/', 'c/d'), 'a/b/c/d');
  assert.equal(parentFolder('a/b/c'), 'a/b');
  assert.equal(parentFolder('a'), '');
  assert.equal(folderName('a/b/c'), 'c');
});

test('lists folders implied by files and empty ones, ignoring case', () => {
  assert.deepEqual(allFolders(['Empty', 'Research'], files), ['Archive', 'Empty', 'Research', 'Research/Leads']);
  assert.deepEqual(childFolders(['Empty'], files, ''), ['Archive', 'Empty', 'Research']);
  assert.deepEqual(childFolders([], files, 'RESEARCH'), ['Research/Leads']);
  assert.deepEqual(filesIn(files, 'Research/Leads').map(file => file.id), [3, 2]);
  assert.deepEqual(folderContents(['Research/Leads/Empty'], files, 'Research'), { files: 2, folders: 2 });
});

test('puts uploaded folders under the current folder', () => {
  assert.equal(uploadFolder('Specs', 'plan.md'), 'Specs');
  assert.equal(uploadFolder('Specs', 'Drop/v1/plan.md'), 'Specs/Drop/v1');
  assert.equal(uploadFolder('', 'Drop/plan.md'), 'Drop');
  assert.equal(uploadFolder('', undefined), '');
});
