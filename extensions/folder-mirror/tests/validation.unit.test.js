import assert from 'node:assert/strict';
import test from 'node:test';

import {buildProfilePathIssues} from '../lib/validation.js';

function inspector(statesByPath) {
    return path => statesByPath[path] ?? 'ok';
}

test('buildProfilePathIssues flags a moved source folder next to its field', () => {
    const issues = buildProfilePathIssues({
        sourcePath: '/old/source',
        targetPath: '/mirror/target',
    }, inspector({'/old/source': 'missing'}));

    assert.equal(issues.length, 1);
    assert.equal(issues[0].field, 'sourcePath');
    assert.equal(issues[0].state, 'missing');
    assert.match(issues[0].message, /Source folder does not exist: \/old\/source/u);
    assert.match(issues[0].message, /moved or deleted/u);
});

test('buildProfilePathIssues flags a missing target and a non-folder path', () => {
    const issues = buildProfilePathIssues({
        sourcePath: '/some/file',
        targetPath: '/gone/target',
    }, inspector({
        '/some/file': 'not-a-directory',
        '/gone/target': 'missing',
    }));

    assert.equal(issues.length, 2);
    assert.equal(issues[0].field, 'sourcePath');
    assert.equal(issues[0].state, 'not-a-directory');
    assert.match(issues[0].message, /Source path is not a folder: \/some\/file/u);
    assert.equal(issues[1].field, 'targetPath');
    assert.match(issues[1].message, /Target folder does not exist: \/gone\/target/u);
});

test('buildProfilePathIssues leaves existing folders and empty paths alone', () => {
    const okInspector = inspector({});

    assert.deepEqual(buildProfilePathIssues({
        sourcePath: '/here/source',
        targetPath: '/here/target',
    }, okInspector), []);

    assert.deepEqual(buildProfilePathIssues({
        sourcePath: '',
        targetPath: '/here/target',
    }, okInspector), []);

    assert.deepEqual(buildProfilePathIssues({
        sourcePath: '/gone/source',
        targetPath: '',
    }, null), []);
});
