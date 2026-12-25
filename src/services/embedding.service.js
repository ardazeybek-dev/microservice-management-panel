/**
 * Turns text into vectors, from whichever provider is configured.
 *
 * Two exist. Gemini is the real one. The local provider is a deterministic
 * hashing embedder that needs no API key, no network and no account, which is
 * what lets the retrieval half of the pipeline be exercised in CI and by
 * anyone who clones this repository — see the note on its honest limits below.
 *
 * Both emit the same number of dimensions so the vector column does not depend
 * on which one is in use, and every chunk records the provider that produced
 * it, because vectors from different models are not comparable.
 */

// Fixed by the vector(768) column. gemini-embedding-001 returns 3072 by
// default and is asked to truncate to this.
const DIMENSIONS = 768;
const GEMINI_MODEL = process.env.EMBEDDING_MODEL || 'gemini-embedding-001';
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_CONCURRENCY = 4;

// ---------------------------------------------------------------------------
// Local provider
// ---------------------------------------------------------------------------

function fnv1a(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash;
}

function tokenize(text) {
    return text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((token) => token.length > 1);
}

/**
 * The hashing trick: each token lands in one dimension, with a sign taken from
 * a second hash so unrelated tokens colliding tend to cancel rather than
 * reinforce. The result is a normalised bag-of-words vector.
 *
 * Be clear about what this is not: it matches on shared words, not on meaning.
 * "car" and "automobile" are as unrelated to it as "car" and "banana". It
 * makes the plumbing — chunking, storage, cosine search, ranking, citations —
 * fully testable offline, and it is a genuinely poor substitute for semantic
 * embeddings. Set GEMINI_API_KEY to get the real thing.
 */
function localEmbed(text) {
    const vector = new Array(DIMENSIONS).fill(0);

    for (const token of tokenize(text)) {
        const hash = fnv1a(token);
        const index = hash % DIMENSIONS;
        const sign = fnv1a(`${token}\0sign`) & 1 ? 1 : -1;
        vector[index] += sign;
    }

    let norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    if (norm === 0) {
        // An empty or stopword-only chunk. A zero vector has no direction, and
        // cosine distance against it is meaningless, so park it somewhere
        // consistent instead.
        vector[0] = 1;
        norm = 1;
    }

    return vector.map((value) => value / norm);
}

const localProvider = {
    name: 'local-hash-v1',
    dimensions: DIMENSIONS,
    isSemantic: false,
    async embedDocuments(texts) {
        return texts.map(localEmbed);
    },
    async embedQuery(text) {
        return localEmbed(text);
    },
};

// ---------------------------------------------------------------------------
// Gemini provider
// ---------------------------------------------------------------------------

/**
 * Truncating an embedding to fewer dimensions costs it its unit length, and
 * Google's guidance is to renormalise afterwards. Cosine distance would
 * survive without this, but the stored vectors would then be the only ones in
 * the table that are not unit length — including next to the local provider's.
 */
function normalize(values) {
    const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
    if (norm === 0) throw new Error('The embedding API returned a zero vector.');
    return values.map((value) => value / norm);
}

/**
 * Called over REST rather than through @google/generative-ai.
 *
 * The SDK's batchEmbedContents is not among the methods gemini-embedding-001
 * advertises, and the SDK has no way to pass outputDimensionality, which is
 * what keeps the response inside the vector(768) column. One fetch is less
 * indirection than working around both.
 */
function createGeminiProvider(apiKey) {
    const embedOne = async (text, taskType) => {
        const response = await fetch(
            `${GEMINI_ENDPOINT}/${GEMINI_MODEL}:embedContent?key=${encodeURIComponent(apiKey)}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    content: { parts: [{ text }] },
                    // Chunks and questions are embedded for different purposes
                    // and the API tunes the vector accordingly; using
                    // RETRIEVAL_DOCUMENT for both degrades ranking.
                    taskType,
                    outputDimensionality: DIMENSIONS,
                }),
            }
        );

        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            // Never let the URL into the message — it carries the API key.
            throw new Error(
                `Embedding request failed (${response.status} from ${GEMINI_MODEL}): ${detail.slice(0, 300)}`
            );
        }

        const body = await response.json();
        const values = body?.embedding?.values;
        if (!Array.isArray(values)) throw new Error('The embedding API returned no vector.');

        return normalize(values);
    };

    /** Small fixed concurrency: the API rate-limits, and documents can be long. */
    const embedAll = async (texts, taskType) => {
        const results = new Array(texts.length);
        let next = 0;

        const worker = async () => {
            while (next < texts.length) {
                const index = next;
                next += 1;
                results[index] = await embedOne(texts[index], taskType);
            }
        };

        await Promise.all(
            Array.from({ length: Math.min(GEMINI_CONCURRENCY, texts.length) }, worker)
        );
        return results;
    };

    return {
        name: GEMINI_MODEL,
        dimensions: DIMENSIONS,
        isSemantic: true,
        async embedDocuments(texts) {
            if (texts.length === 0) return [];
            return embedAll(texts, 'RETRIEVAL_DOCUMENT');
        },
        async embedQuery(text) {
            return embedOne(text, 'RETRIEVAL_QUERY');
        },
    };
}

// ---------------------------------------------------------------------------
// On-device provider
// ---------------------------------------------------------------------------

const ONNX_MODEL = 'Xenova/bge-base-en-v1.5';
// The model card asks for this in front of questions, and only questions.
const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

/**
 * Real semantic embeddings with no API key: a quantised BGE model on the CPU.
 *
 * @huggingface/transformers is deliberately not in package.json. It pulls in a
 * native ONNX runtime that most users of this repository never need. Install
 * it on demand: npm install --no-save @huggingface/transformers
 */
function createOnnxProvider() {
    let extractor;
    const embed = async (texts) => {
        extractor ??= import('@huggingface/transformers').then(({ pipeline }) =>
            pipeline('feature-extraction', ONNX_MODEL, { dtype: 'q8' })
        ).catch((err) => {
            // A failed download must not fail every request until a restart.
            extractor = undefined;
            throw err;
        });
        const output = await (await extractor)(texts, { pooling: 'cls', normalize: true });
        return output.tolist();
    };

    return {
        name: 'bge-base-en-v1.5-q8',
        dimensions: DIMENSIONS,
        isSemantic: true,
        async embedDocuments(texts) {
            const vectors = [];
            for (let i = 0; i < texts.length; i += 8) vectors.push(...(await embed(texts.slice(i, i + 8))));
            return vectors;
        },
        async embedQuery(text) {
            return (await embed([BGE_QUERY_PREFIX + text]))[0];
        },
    };
}

// ---------------------------------------------------------------------------

let cachedProvider = null;
let cachedFor = null;

/**
 * EMBEDDING_PROVIDER=local forces the offline embedder even when a key is
 * present — useful for tests, and for reproducing what a keyless clone sees.
 * EMBEDDING_PROVIDER=onnx runs a semantic model on this machine.
 */
function getEmbeddingProvider() {
    const forced = process.env.EMBEDDING_PROVIDER;
    const apiKey = process.env.GEMINI_API_KEY;
    const signature = `${forced || ''}:${apiKey ? 'key' : 'nokey'}`;

    if (cachedProvider && cachedFor === signature) return cachedProvider;

    if (forced === 'onnx') cachedProvider = createOnnxProvider();
    else cachedProvider = forced === 'local' || !apiKey ? localProvider : createGeminiProvider(apiKey);
    cachedFor = signature;
    return cachedProvider;
}

/** pgvector accepts its literal form as text; node-postgres has no native type. */
function toVectorLiteral(values) {
    return `[${values.join(',')}]`;
}

module.exports = {
    getEmbeddingProvider,
    toVectorLiteral,
    DIMENSIONS,
    // Exported for the tests that assert the two providers stay interchangeable.
    localProvider,
};
