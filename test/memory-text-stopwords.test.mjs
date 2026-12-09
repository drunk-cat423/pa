import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { memoryWords, rawMemoryWords, STOP_WORDS } from '../dist/memory-text.js';

test('memoryWords filters Chinese and English stop-words while preserving NFKC, lowercase, and all-stopword fallback', () => {
  assert.ok(STOP_WORDS.has('的'));
  assert.ok(STOP_WORDS.has('the'));

  assert.deepEqual(memoryWords('这个方案在TypeScript里可以实现并发队列的啊'), ['方案', 'typescript', '里', '实现', '并发', '队列']);
  assert.deepEqual(memoryWords('The architecture of this system is for caching in memory'), [
    'architecture', 'system', 'caching', 'memory',
  ]);
  assert.deepEqual(memoryWords('Ｐｙｔｈｏｎ and Ｒｕｓｔ'), ['python', 'rust']);

  // Critical fallback: all-stopword input must never collapse to zero tokens.
  const allZhStop = memoryWords('这个那个什么怎么可以');
  assert.ok(allZhStop.length > 0, 'all-stopword Chinese input must fall back to raw tokens');
  assert.deepEqual(allZhStop, rawMemoryWords('这个那个什么怎么可以'));

  const allEnStop = memoryWords('the is and or for');
  assert.ok(allEnStop.length > 0, 'all-stopword English input must fall back to raw tokens');
  assert.deepEqual(allEnStop, rawMemoryWords('the is and or for'));

  assert.deepEqual(memoryWords('   ，。！？  '), []);
});

test('500-message synthetic Chinese corpus FTS5 hit noise benchmark before vs after stop-word filtering', t => {
  const fillerTemplates = [
    '我今天在食堂吃了一个很普通的午饭，感觉还可以。',
    '你昨天说的那个电影我也去看了，但是没有想象中那么好。',
    '他在公司和同事一起讨论了一下周末去哪里爬山。',
    '如果明天下雨的话，我们就不要去公园散步了吧。',
    '因为最近工作很忙，所以我每天晚上都在看书休息。',
    '这个事情你怎么看呢？我觉得可以再观察一下再说。',
    '她把那个快递从楼下拿上来给了自己的室友。',
    '大家都觉得这个方案有点复杂，但是没有更好的办法啊。',
    '嗯，我也这么认为，不过还是要和领导确认一下才行。',
    '对于这个问题，其实我们之前已经讨论过很多次了。',
  ];
  const targetMessages = [
    '文档一：关于量子纠缠与量子计算门电路的实验记录。',
    '文档二：Rust所有权借用检查器与生命周期标注解析。',
    '文档三：分布式共识算法Raft的领导者选举与日志复制。',
    '文档四：TypeScript条件类型推断与协变逆变约束实践。',
    '文档五：PostgreSQL多版本并发控制MVCC与索引膨胀治理。',
  ];

  const corpus = [];
  for (let i = 0; i < 495; i++) {
    corpus.push(`${fillerTemplates[i % fillerTemplates.length]} 编号${i}`);
  }
  corpus.push(...targetMessages);
  assert.equal(corpus.length, 500);

  const queries = [
    { text: '我在这个项目里是怎么设计分布式共识机制的', expectSubstring: 'Raft' },
    { text: '请问我的量子计算实验记录是在哪里看的', expectSubstring: '量子纠缠' },
    { text: '有没有一个关于Rust所有权生命周期的介绍', expectSubstring: 'Rust所有权' },
    { text: '为什么这个PostgreSQL多版本并发控制可以这样写', expectSubstring: 'MVCC' },
    { text: '你觉得TypeScript的协变逆变怎么理解啊', expectSubstring: 'TypeScript条件类型' },
  ];

  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  db.exec(`
    CREATE TABLE corpus(id INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE VIRTUAL TABLE fts_before USING fts5(doc_id UNINDEXED, tokens, tokenize='unicode61');
    CREATE VIRTUAL TABLE fts_after USING fts5(doc_id UNINDEXED, tokens, tokenize='unicode61');
  `);

  const insertCorpus = db.prepare('INSERT INTO corpus(id, body) VALUES (?, ?)');
  const insertBefore = db.prepare('INSERT INTO fts_before(doc_id, tokens) VALUES (?, ?)');
  const insertAfter = db.prepare('INSERT INTO fts_after(doc_id, tokens) VALUES (?, ?)');

  for (let i = 0; i < corpus.length; i++) {
    const id = i + 1;
    const text = corpus[i];
    insertCorpus.run(id, text);
    insertBefore.run(id, rawMemoryWords(text).join(' '));
    insertAfter.run(id, memoryWords(text).join(' '));
  }

  const RUNS = 5;
  let totalBeforeHits = 0;
  let totalAfterHits = 0;
  let totalBeforeFalsePositives = 0;
  let totalAfterFalsePositives = 0;

  const startMs = performance.now();
  for (let run = 0; run < RUNS; run++) {
    for (const q of queries) {
      const beforeWords = [...new Set(rawMemoryWords(q.text))];
      const afterWords = [...new Set(memoryWords(q.text))];
      const beforeMatch = beforeWords.map(w => `"${w.replaceAll('"', '""')}"`).join(' OR ');
      const afterMatch = afterWords.map(w => `"${w.replaceAll('"', '""')}"`).join(' OR ');

      const beforeRows = db.prepare(`
        SELECT c.body FROM fts_before f JOIN corpus c ON c.id = f.doc_id
        WHERE fts_before MATCH ? ORDER BY bm25(fts_before)
      `).all(beforeMatch);
      const afterRows = db.prepare(`
        SELECT c.body FROM fts_after f JOIN corpus c ON c.id = f.doc_id
        WHERE fts_after MATCH ? ORDER BY bm25(fts_after)
      `).all(afterMatch);

      totalBeforeHits += beforeRows.length;
      totalAfterHits += afterRows.length;
      totalBeforeFalsePositives += beforeRows.filter(r => !String(r.body).includes(q.expectSubstring)).length;
      totalAfterFalsePositives += afterRows.filter(r => !String(r.body).includes(q.expectSubstring)).length;

      assert.ok(afterRows.some(r => String(r.body).includes(q.expectSubstring)),
        `filtered FTS must still retrieve target for query: ${q.text}`);
    }
  }
  const elapsedMs = performance.now() - startMs;

  const avgBeforeFp = totalBeforeFalsePositives / (RUNS * queries.length);
  const avgAfterFp = totalAfterFalsePositives / (RUNS * queries.length);
  const reductionPct = ((totalBeforeFalsePositives - totalAfterFalsePositives) / totalBeforeFalsePositives) * 100;

  console.log(JSON.stringify({
    corpusSize: corpus.length,
    queriesPerRun: queries.length,
    runs: RUNS,
    totalBeforeHits,
    totalAfterHits,
    totalBeforeFalsePositives,
    totalAfterFalsePositives,
    avgFalsePositivesPerQueryBefore: Number(avgBeforeFp.toFixed(2)),
    avgFalsePositivesPerQueryAfter: Number(avgAfterFp.toFixed(2)),
    noiseReductionPct: Number(reductionPct.toFixed(2)),
    elapsedMs: Number(elapsedMs.toFixed(2)),
  }));

  assert.ok(totalBeforeFalsePositives > 1000, 'baseline without stop-words should have heavy false-positive noise');
  assert.ok(reductionPct >= 80,
    `stop-word filtering must substantially cut FTS5 false-positive noise (got ${reductionPct.toFixed(2)}%)`);
});
