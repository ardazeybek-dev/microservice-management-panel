/**
 * Measures how often retrieval finds the right document, per search mode.
 *
 *   npm run eval                              offline hashing embedder
 *   EMBEDDING_PROVIDER=onnx npm run eval      semantic model on this machine
 *   ... -- --min-recall3 0.8                  exit 1 when hybrid drops below
 *
 * It runs the real ingestion and the real SQL in a throwaway database, so a
 * change to chunking, embedding or ranking shows up here as a number.
 */
const wantedProvider = process.env.EMBEDDING_PROVIDER || 'local';
process.env.TEST_DB_NAME = 'retrieval_eval_test';
const createDatabase = require('../tests/globalSetup');
const dropDatabase = require('../tests/globalTeardown');
process.env.EMBEDDING_PROVIDER = wantedProvider; // the test setup pins it to local

const { documents, questions } = require('./dataset.json');

const TOP = 10;

function summarize(ranks) {
    const share = (k) => ranks.filter((rank) => rank && rank <= k).length / ranks.length;
    const mrr = ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / ranks.length;
    return { 'recall@1': share(1), 'recall@3': share(3), [`MRR@${TOP}`]: mrr };
}

async function main() {
    const flag = process.argv.indexOf('--min-recall3');
    const floor = flag === -1 ? null : Number(process.argv[flag + 1]);
    if (floor !== null && !(floor >= 0 && floor <= 1)) throw new Error('--min-recall3 needs a number from 0 to 1.');

    await createDatabase();
    const { pool } = require('../src/config/db');
    const { ingestDocument, searchChunks, SEARCH_MODES } = require('../src/services/document.service');
    const { getEmbeddingProvider } = require('../src/services/embedding.service');

    try {
        for (const [title, content] of Object.entries(documents)) await ingestDocument({ title, content });

        const table = {};
        const misses = [];
        for (const mode of SEARCH_MODES) {
            const results = [];
            for (const { type, question, answer } of questions) {
                const titles = (await searchChunks(question, TOP, { mode })).map((match) => match.documentTitle);
                const rank = titles.indexOf(answer) + 1 || null;
                results.push({ type, rank });
                if (mode === 'hybrid' && !(rank <= 3 && rank)) misses.push(`${question} (wanted ${answer}, got ${titles[0]})`);
            }
            for (const type of ['all', 'exact', 'wording', 'paraphrase']) {
                const ranks = results.filter((r) => type === 'all' || r.type === type).map((r) => r.rank);
                const row = summarize(ranks);
                table[`${mode} / ${type} (${ranks.length})`] = Object.fromEntries(
                    Object.entries(row).map(([name, value]) => [name, Number(value.toFixed(3))])
                );
                if (mode === 'hybrid' && type === 'all' && floor !== null && row['recall@3'] < floor) process.exitCode = 1;
            }
        }

        console.log(`Embedding model: ${getEmbeddingProvider().name}, ${Object.keys(documents).length} documents`);
        console.table(table);
        if (misses.length) console.log(`Hybrid misses outside the top 3:\n- ${misses.join('\n- ')}`);
        if (process.exitCode) console.error(`Hybrid recall@3 is below the floor of ${floor}.`);
    } finally {
        await pool.end();
        await dropDatabase();
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
