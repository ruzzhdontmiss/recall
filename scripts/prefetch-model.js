#!/usr/bin/env node
// Optional first-run model download. Loads the configured embedding provider and
// embeds one probe so the model is fetched into EMBEDDINGS_CACHE_DIR now rather
// than during the first search.
//
//   node scripts/prefetch-model.js
//
// Exits non-zero when the configured dense provider cannot be loaded, so an
// offline installation can tell the difference between "cached" and "will fall
// back to lexical search".

const embeddings = require("../lib/embeddings");

async function main() {
  const requested = embeddings.requestedProvider();
  await embeddings.getImpl();
  const active = embeddings.getProviderName();
  const probe = await embeddings.embed("Recall local embedding warmup probe");
  if (requested !== "tfidf" && active === "tfidf") {
    console.error(
      `[prefetch] requested ${requested} but the provider fell back to tf-idf; ` +
        "check network access or set EMBEDDINGS_OFFLINE=1 with a local model path"
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `[prefetch] provider=${active} space=${embeddings.activeSpace()}` +
      (probe ? ` dimensions=${probe.length}` : " (lexical)")
  );
}

main().catch((err) => {
  console.error(`[prefetch] failed: ${err.message}`);
  process.exitCode = 1;
});
