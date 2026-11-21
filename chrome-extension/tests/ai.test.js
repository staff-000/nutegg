// ============================================================
// NutEgg Chrome Extension AI Unit Tests (Testing ai-core.js bundle)
// ============================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const bundlePath = path.join(__dirname, "../dist/ai-core.js");
const bundleCode = fs.readFileSync(bundlePath, "utf8");
const NutEggAI = new Function(bundleCode + "\nreturn NutEggAI;")();

test('credit providers report unrounded remaining balances and local HTTP failures report errors', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [provider, body, expected] of [
      ['openrouter', { data: { total_credits: 1, total_usage: 1 } }, 0],
      ['deepseek', { balance_infos: [{ currency: 'USD', total_balance: '0.001' }] }, 0.001],
    ]) {
      globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 200 });
      const credit = await NutEggAI.checkCreditAI({ chromeAiProvider: provider, chromeAiApiKey: 'key' });
      assert.equal(credit.hasBalance, true);
      assert.equal(credit.remainingCredits, expected);
    }
    globalThis.fetch = async () => new Response('', { status: 503 });
    const credit = await NutEggAI.checkCreditAI({ chromeAiProvider: 'local' });
    assert.match(credit.error, /HTTP 503/);
  } finally { globalThis.fetch = originalFetch; }
});

const {
  renderPrompt,
  chunkContent,
  parseJson,
  PROVIDER_CATALOG,
  resolveConfig,
  AIProcessor,
} = NutEggAI;

test('thought-only API responses fail with safe completion metadata instead of becoming answers', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const provider of ['google', 'openai']) {
      const body = provider === 'google' ? {
        candidates: [{ content: { parts: [{ thought: true, text: 'PRIVATE_THOUGHT' }] }, finishReason: 'MAX_TOKENS' }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 0, thoughtsTokenCount: 8, totalTokenCount: 11 },
      } : {
        choices: [{ message: { content: '', reasoning_content: 'PRIVATE_THOUGHT' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 3, completion_tokens: 8, total_tokens: 11, completion_tokens_details: { reasoning_tokens: 8, private: 'PRIVATE_KEY' } },
      };
      globalThis.fetch = async () => new Response(JSON.stringify({ ...body, private: 'PRIVATE_KEY' }));
      const settings = { aiProvider: provider, aiApiKey: 'PRIVATE_KEY', aiModel: 'custom-model' };
      await assert.rejects(NutEggAI.chatAI('PRIVATE_PROMPT', 10, resolveConfig(settings)), error => {
        assert.equal(error.code, 'invalid_response');
        assert.equal(error.completion.finishReason, 'length');
        assert.equal(error.completion.reasoningPresent, true);
        assert.equal(error.completion.usage.completion_tokens_details.reasoning_tokens, 8);
        assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE_/);
        return true;
      });
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('Claude API replies skip thinking blocks and report truncation when no answer remains', async (t) => {
  const config = resolveConfig({ aiProvider: 'anthropic', aiApiKey: 'key', aiModel: 'claude-haiku-5-5' });
  const thinking = [
    { type: 'thinking', thinking: 'PRIVATE_THOUGHT', signature: 'sig' },
    { type: 'redacted_thinking', data: 'opaque' },
  ];
  const reply = (content, stop_reason) => new Response(JSON.stringify({
    id: 'msg_1',
    model: 'claude-haiku-5-5',
    content,
    stop_reason,
    usage: { input_tokens: 3, output_tokens: 9 },
  }));

  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    reply([...thinking, { type: 'text', text: 'ANSWER' }], 'end_turn')
  );
  assert.equal(await NutEggAI.chatAI('prompt', 800, config), 'ANSWER');

  fetch.mock.mockImplementation(async () => reply(thinking, 'max_tokens'));
  await assert.rejects(NutEggAI.chatAI('prompt', 800, config), error => {
    assert.equal(error.code, 'invalid_response');
    assert.equal(error.completion.finishReason, 'length');
    assert.doesNotMatch(JSON.stringify(error), /PRIVATE_THOUGHT/);
    return true;
  });
});

test('subscription auth normalization strips API credentials and is idempotent', async () => {
  for (const provider of ['google', 'openai', 'anthropic']) {
    for (const prefix of ['ai', 'chromeAi']) {
      const settings = NutEggAI.normalizeAISettings({ [prefix + 'Provider']: provider, [prefix + 'AuthMethod']: 'subscription', [prefix + 'ApiKey']: 'api-secret', [prefix + 'Model']: 'custom-model' });
      assert.equal(settings[prefix + 'Provider'], provider);
      assert.equal(settings[prefix + 'AuthMethod'], 'subscription');
      assert.equal(settings[prefix + 'ApiKey'], '');
      assert.equal(settings[prefix + 'Model'], 'custom-model');
      assert.deepEqual(NutEggAI.normalizeAISettings(settings), settings);
      const config = resolveConfig(settings);
      assert.equal(config.client.baseURL, undefined); assert.equal(config.client.apiKey, '');
      assert.equal(NutEggAI.isAIConfigured(settings), true);
      await assert.rejects(NutEggAI.chatAI('test', 100, config), error => error.code === 'subscription_requires_obsidian');
    }
  }
  const api = NutEggAI.normalizeAISettings({ aiProvider: 'openai', aiApiKey: 'api-secret' });
  assert.equal(api.aiAuthMethod, 'apiKey'); assert.equal(api.aiApiKey, 'api-secret');
});

test('subscription requests use only the injected executor and status consumes no inference', async () => {
  let calls = 0;
  const settings = { aiProvider: 'openai', aiAuthMethod: 'subscription', aiModel: 'custom-model' };
  const client = new NutEggAI.AIClient(settings, {
    chat: async (provider, model, prompt) => { calls++; assert.equal(provider, 'openai'); assert.equal(model, 'custom-model'); return 'Summary'; },
    status: async () => ({ state: 'ready', message: 'Connected through Codex' }),
  });
  const status = await client.checkCredit(settings);
  assert.equal(status.hasBalance, false); assert.equal(status.subscriptionState, 'ready'); assert.equal(calls, 0);
  assert.equal(await client.chat('test', 100), 'Summary'); assert.equal(calls, 1);
});

test("AI Processor - renderPrompt", () => {
  const tpl = "Hello {{name}}, welcome to {{place}}! Unknown: {{missing}}";
  const rendered = renderPrompt(tpl, { name: "NutEgg", place: "Chrome" });
  assert.equal(rendered, "Hello NutEgg, welcome to Chrome! Unknown: ");
});

test("AI Processor - parseJson handles code fences", () => {
  const fenced = '```json\n{"titleVerdict": "Yes", "coreSummary": ["item 1"]}\n```';
  const parsed = parseJson(fenced);
  assert.deepEqual(parsed, { titleVerdict: "Yes", coreSummary: ["item 1"] });
});

test("AI Processor - parseJson handles unescaped control chars and trailing commas", () => {
  const malformed = '{\n  "titleVerdict": "Multi\nLine",\n  "coreSummary": ["item 1",],\n}';
  const parsed = parseJson(malformed);
  assert.ok(parsed);
  assert.equal(parsed.titleVerdict, "Multi\nLine");
  assert.equal(parsed.coreSummary.length, 1);
});

test("AI Processor - chunkContent handles short content", () => {
  const short = "This is a short article under threshold.";
  const chunks = chunkContent(short, []);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].content, short);
});

test("AI Processor - chunkContent splits timestamped transcripts", () => {
  const lines = [];
  for (let i = 0; i < 200; i++) {
    lines.push(`[${String(i).padStart(2, "0")}:00] Line of speech number ${i} with extra text to expand length.`);
  }
  const full = lines.join("\n");
  const chunks = chunkContent(full, [{ time: "05:00", title: "Chapter 1" }], 1000);
  assert.ok(chunks.length > 1);
  assert.equal(chunks[0].index, 0);
  assert.equal(chunks[chunks.length - 1].index, chunks.length - 1);
});

test("AI Client - PROVIDER_CATALOG completeness", () => {
  const expected = ["google", "openai", "anthropic", "deepseek", "openrouter", "local"];
  assert.deepEqual(Object.keys(PROVIDER_CATALOG).sort(), [...expected].sort());
  for (const id of expected) {
    assert.ok(PROVIDER_CATALOG[id], `Missing provider ${id}`);
    assert.ok(PROVIDER_CATALOG[id].connection, `Missing endpoint for ${id}`);
  }
});

test("AI Client - resolveConfig default to Gemini / Anthropic", () => {
  const conf = resolveConfig({});
  assert.ok(conf.provider);
  assert.ok(conf.client.baseURL);
});

test("AI Client - resolveConfig OpenRouter", () => {
  const conf = resolveConfig({ chromeAiProvider: "openrouter", chromeAiApiKey: "sk-or-test" });
  assert.equal(conf.provider, "openrouter");
  assert.equal(conf.client.apiKey, "sk-or-test");
  assert.ok(conf.client.defaultHeaders["HTTP-Referer"]);
});

test("AI Client - catalog defaults apply only when no model is saved", () => {
  for (const [provider, catalog] of Object.entries(PROVIDER_CATALOG)) {
    if (provider === "local") continue;
    assert.equal(resolveConfig({ chromeAiProvider: provider }).model, catalog.defaultModel);
    assert.equal(resolveConfig({ aiProvider: provider, aiModel: "" }).model, catalog.defaultModel);
    for (const savedModel of [catalog.models.at(-1), "custom-working-model"]) {
      assert.equal(resolveConfig({ chromeAiProvider: provider, chromeAiModel: savedModel }).model, savedModel);
      assert.equal(resolveConfig({ aiProvider: provider, aiModel: savedModel }).model, savedModel);
    }
  }
  assert.equal(resolveConfig({ aiProvider: "openrouter", aiModel: "deepseek/deepseek-chat" }).model,
    "deepseek/deepseek-chat");
  assert.equal(resolveConfig({ aiProvider: "deepseek" }).model, PROVIDER_CATALOG.deepseek.defaultModel);
});

test("AI Processor - AIProcessor class available in Chrome bundle", () => {
  assert.ok(AIProcessor);
  const processor = new AIProcessor({});
  assert.equal(typeof processor.analyzeContent, "function");
  assert.equal(typeof processor.analyzeEggs, "function");
  assert.equal(typeof processor.analyze, "function");
});

test("AI Processor - follows outputLanguage setting", () => {
  const processorDefault = new AIProcessor({ settings: {} });
  const rulesDefault = processorDefault.getContentOutputRules();
  assert.ok(rulesDefault.includes("the same language as the captured content"));

  const processorZh = new AIProcessor({ settings: { outputLanguage: "Chinese" } });
  const rulesZh = processorZh.getContentOutputRules();
  assert.ok(rulesZh.includes("Chinese"));
  assert.ok(rulesZh.includes("translate into Chinese"));

  // Payload outputLanguage overrides settings
  const rulesPayload = processorZh.getContentOutputRules({ outputLanguage: "Japanese" });
  assert.ok(rulesPayload.includes("Japanese"));
  assert.ok(rulesPayload.includes("translate into Japanese"));
});

test("AI Processor - respects promptOverrides in standalone settings", () => {
  const customTpl = "CUSTOM CONTENT ANALYSIS TEMPLATE {{title}}";
  const processor = new AIProcessor({
    settings: {
      chromeAiPromptOverrides: {
        contentAnalysis: customTpl,
      },
    },
  });
  assert.equal(processor.getPrompt("contentAnalysis"), customTpl);
});

test("AI Processor - updated mind map prompt instructions", () => {
  const { PROMPTS } = NutEggAI;
  assert.ok(PROMPTS.contentTaskDefault.includes("Mind Map"));
  assert.ok(PROMPTS.contentTaskDefault.includes("up to 3 levels deep"));
  assert.ok(PROMPTS.contentAnalysis.includes('"mindMap"'));
  assert.ok(PROMPTS.contentAnalysis.includes("up to 3 levels deep total"));
  assert.ok(PROMPTS.aggregateContent.includes('"mindMap"'));
  assert.ok(PROMPTS.aggregateContent.includes("synthesized concept tree for the entire work, up to 3 levels deep"));
});

test("AI Processor - parseMindMap in Chrome bundle handles up to 3 levels deep", () => {
  const processor = new AIProcessor({});
  const raw = [
    {
      name: "Root",
      detail: "Root concept",
      children: [
        {
          name: "Sub",
          detail: "Sub concept",
          children: [{ name: "Leaf", detail: "Leaf detail" }],
        },
      ],
    },
  ];
  const out = processor.parseMindMap(raw);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, "Root");
  assert.equal(out[0].children[0].name, "Sub");
  assert.equal(out[0].children[0].children[0].name, "Leaf");
});

test("Analysis Sections - DEFAULT_ANALYSIS_SECTIONS keeps discussion opt-in", () => {
  const { DEFAULT_ANALYSIS_SECTIONS } = NutEggAI;
  assert.ok(DEFAULT_ANALYSIS_SECTIONS);
  assert.equal(DEFAULT_ANALYSIS_SECTIONS.titleVerdict, true);
  assert.equal(DEFAULT_ANALYSIS_SECTIONS.coreSummary, true);
  assert.equal(DEFAULT_ANALYSIS_SECTIONS.mindMap, true);
  assert.equal(DEFAULT_ANALYSIS_SECTIONS.discussion, false);
  assert.equal(Object.keys(DEFAULT_ANALYSIS_SECTIONS).length, 4);
});

test("Analysis Sections - pruneTaskContent prunes disabled tasks and renumbers", () => {
  const { pruneTaskContent, PROMPTS } = NutEggAI;
  const defaultTask = PROMPTS.contentTaskDefault;

  // All enabled
  const all = pruneTaskContent(defaultTask, { titleVerdict: true, coreSummary: true, mindMap: true });
  assert.ok(all.includes("1. Title Verdict:"));
  assert.ok(all.includes("2. Core Summary:"));
  assert.ok(all.includes("3. Mind Map:"));

  // Mind map disabled
  const noMm = pruneTaskContent(defaultTask, { titleVerdict: true, coreSummary: true, mindMap: false });
  assert.ok(noMm.includes("1. Title Verdict:"));
  assert.ok(noMm.includes("2. Core Summary:"));
  assert.ok(!noMm.includes("Mind Map"));

  // Mind map disabled
  const summaryOnly = pruneTaskContent(defaultTask, { titleVerdict: true, coreSummary: true, mindMap: false });
  assert.ok(summaryOnly.includes("1. Title Verdict:"));
  assert.ok(summaryOnly.includes("2. Core Summary:"));
  assert.ok(!summaryOnly.includes("Chapter Map"));
  assert.ok(!summaryOnly.includes("Mind Map"));
});

test("Analysis Sections - pruneSchemaFromTemplate prunes disabled schema keys", () => {
  const { pruneSchemaFromTemplate } = NutEggAI;
  const schemaText = `{
  "titleVerdict": "verdict",
  "coreSummary": ["point 1"],
  "mindMap": [{"name": "topic"}],
  "customQuestionAnswers": []
}`;

  const noMm = { titleVerdict: true, coreSummary: true, mindMap: false };
  const pruned = pruneSchemaFromTemplate(schemaText, noMm);
  assert.ok(pruned.includes('"titleVerdict"'));
  assert.ok(pruned.includes('"coreSummary"'));
  assert.ok(!pruned.includes('"mindMap"'));
  assert.ok(!pruned.includes('"chapterMap"'));
  assert.ok(!pruned.includes('"isLongForm"'));
  assert.ok(pruned.includes('"customQuestionAnswers"'));
});

test("Analysis Sections - applyPrunedSections leaves prompt untouched when all enabled", () => {
  const { applyPrunedSections, PROMPTS, DEFAULT_ANALYSIS_SECTIONS } = NutEggAI;
  const tpl = PROMPTS.contentAnalysis;
  const pruned = applyPrunedSections(tpl, DEFAULT_ANALYSIS_SECTIONS, false);
  assert.equal(pruned, tpl);
});

test("Analysis Sections - applyPrunedSections prunes prompt when mindMap is false", () => {
  const { applyPrunedSections, PROMPTS } = NutEggAI;
  const tpl = PROMPTS.contentAnalysis;
  const pruned = applyPrunedSections(tpl, { titleVerdict: true, coreSummary: true, mindMap: false }, false);

  assert.ok(!pruned.includes('"mindMap"'));
  assert.ok(!pruned.includes('"chapterMap"'));
  assert.ok(!pruned.includes('"isLongForm"'));
  assert.ok(!pruned.includes("- mindMap:"));
  assert.ok(pruned.includes('"titleVerdict"'));
  assert.ok(pruned.includes('"coreSummary"'));
});

test("Analysis Sections - analyzeContent sends pruned prompt and handles response", async () => {
  let promptPassedToAI = "";
  const processor = new AIProcessor({
    settings: {
      chromeAiProvider: "openai",
      chromeAiApiKey: "test-key",
    },
  });

  // Mock callAI to inspect prompt and return minimal valid JSON
  processor.callAI = async (prompt) => {
    promptPassedToAI = prompt;
    return JSON.stringify({
      titleVerdict: "Direct answer.",
      coreSummary: ["Point 1", "Point 2"],
    });
  };

  const result = await processor.analyzeContent({
    url: "https://example.com/test",
    title: "Test Page",
    content: "Short content to analyze.",
    sourceType: "webpage",
    enabledSections: {
      titleVerdict: true,
      coreSummary: true,
      mindMap: false,
    },
  });

  // Prompt verified: no mindMap or chapterMap requested
  assert.ok(!promptPassedToAI.includes('"mindMap"'));
  assert.ok(!promptPassedToAI.includes('"chapterMap"'));
  assert.ok(!promptPassedToAI.includes("Mind Map:"));

  // Result verified: titleVerdict and coreSummary populated, disabled sections are empty
  assert.equal(result.titleVerdict, "Direct answer.");
  assert.deepEqual(result.coreSummary, ["Point 1", "Point 2"]);
  assert.deepEqual(result.mindMap, []);
});

test("Analysis Sections - preserves user-customized rules from template", () => {
  const { pruneRulesFromTemplate, applyPrunedSections } = NutEggAI;

  const customRules = [
    "- titleVerdict must be bold and decisive.",
    "- coreSummary: Exactly 4 bullets, include key metrics and numbers.",
    "- mindMap: Limit to 2 levels deep, start with emoji for each branch.",
    "- customUserRule: Always verify technical terms.",
  ].join("\n");

  // When mindMap is disabled, titleVerdict, coreSummary and customUserRule are preserved
  const prunedRules = pruneRulesFromTemplate(customRules, {
    titleVerdict: true,
    coreSummary: true,
    mindMap: false,
  });

  assert.ok(prunedRules.includes("- titleVerdict must be bold and decisive."));
  assert.ok(prunedRules.includes("- coreSummary: Exactly 4 bullets, include key metrics and numbers."));
  assert.ok(prunedRules.includes("- customUserRule: Always verify technical terms."));
  assert.ok(!prunedRules.includes("mindMap"));

  // Full template test
  const customTpl = `## Task
1. Title Verdict: Direct answer
2. Core Summary: User bullet rule
3. Mind Map: User tree rule

## Output Format
{
  "titleVerdict": "verdict",
  "coreSummary": ["item 1"],
  "mindMap": [{"name": "root"}],
  "customQuestionAnswers": []
}

## Output Rules
- titleVerdict must be concise.
- coreSummary: Custom user instruction: at most 5 bullets with stats.
- mindMap: Custom user instruction: max 2 levels.
- extraRule: Be friendly.
{{shared_output_rules}}`;

  const prunedTpl = applyPrunedSections(customTpl, {
    titleVerdict: true,
    coreSummary: true,
    mindMap: false,
  });

  // User's custom coreSummary rule and extraRule are preserved
  assert.ok(prunedTpl.includes("Custom user instruction: at most 5 bullets with stats."));
  assert.ok(prunedTpl.includes("- extraRule: Be friendly."));
  assert.ok(!prunedTpl.includes("Custom user instruction: max 2 levels."));
  assert.ok(!prunedTpl.includes('"mindMap"'));
});

test("Analysis Sections - preserves user-customized task wording from template", () => {
  const { pruneTaskContent } = NutEggAI;

  const userCustomTask = [
    "1. Title Verdict: In 1 punchy sentence, tell me the verdict.",
    "2. Core Summary: 5 detailed takeaways with bullet emojis.",
    "3. Mind Map: Text outline up to 2 tiers.",
  ].join("\n");

  const pruned = pruneTaskContent(userCustomTask, {
    titleVerdict: true,
    coreSummary: true,
    mindMap: false,
  });

  assert.equal(
    pruned,
    "1. Title Verdict: In 1 punchy sentence, tell me the verdict.\n2. Core Summary: 5 detailed takeaways with bullet emojis."
  );
});

test("Chunker - toSeconds handles bracketed and standard timestamps", () => {
  const { toSeconds } = NutEggAI;

  assert.equal(toSeconds("05:00"), 300);
  assert.equal(toSeconds("[05:00]"), 300);
  assert.equal(toSeconds("[01:23:45]"), 5025);
  assert.equal(toSeconds("01:23:45"), 5025);
  assert.equal(toSeconds("[ 02:30 ]"), 150);
  assert.equal(toSeconds("invalid"), 0);
  assert.equal(toSeconds(""), 0);
});

test("JSON Repair - parseJson does not execute arbitrary code", () => {
  const malicious = '{"status": process.exit ? "test" : "fail"}';
  const parsed = parseJson(malicious);
  assert.deepEqual(parsed, {});
});

test("Analysis Sections - applyPrunedSections prunes task even when ## Task is the last section", () => {
  const { applyPrunedSections } = NutEggAI;

  const tplTrailingTask = `## Instructions
Some preamble.

## Output Format
{
  "titleVerdict": "string",
  "mindMap": []
}

## Task
1. Title Verdict: Say yes or no.
2. Mind Map: Draw outline.`;

  const pruned = applyPrunedSections(tplTrailingTask, {
    titleVerdict: true,
    coreSummary: false,
    mindMap: false,
  });

  assert.ok(pruned.includes("1. Title Verdict: Say yes or no."));
  assert.ok(!pruned.includes("2. Mind Map"));
  assert.ok(!pruned.includes('"mindMap"'));
});

test("AI Processor - getContentOutputRules removes grounding for scope 'beyond'", () => {
  const processor = new AIProcessor({
    settings: {
      chromeAiProvider: "openai",
      chromeAiApiKey: "test-key",
    },
  });

  const withinRules = processor.getContentOutputRules({ sourceType: "webpage" }, "within");
  assert.ok(withinRules.includes("- Grounding:"));
  assert.ok(withinRules.includes("- Source References:"));

  const beyondRules = processor.getContentOutputRules({ sourceType: "webpage" }, "beyond");
  assert.equal(beyondRules.includes("- Grounding:"), false);
  assert.ok(beyondRules.includes("- Source References:"));
});

test("AI Processor - analyzeContent passes scope to custom question answers", async () => {
  const processor = new AIProcessor({
    settings: {
      chromeAiProvider: "openai",
      chromeAiApiKey: "test-key",
    },
  });

  processor.callAI = async () => JSON.stringify({
    titleVerdict: "Direct answer.",
    coreSummary: ["Point 1"],
    customQuestionAnswers: [{ question: "Is this true?", answer: "Yes." }],
  });

  const resWithin = await processor.analyzeContent({
    url: "https://example.com/test",
    title: "Test Page",
    content: "Short content.",
    sourceType: "webpage",
    questions: ["Is this true?"],
    questionsScope: "within",
  });
  assert.equal(resWithin.customQuestionAnswers[0].scope, "within");

  const resBeyond = await processor.analyzeContent({
    url: "https://example.com/test",
    title: "Test Page",
    content: "Short content.",
    sourceType: "webpage",
    questions: ["Is this true?"],
    questionsScope: "beyond",
  });
  assert.equal(resBeyond.customQuestionAnswers[0].scope, "beyond");
});

test("AI Processor - askFollowUp attaches scope and modifies grounding rule", async () => {
  let capturedPrompt = "";
  const processor = new AIProcessor({
    settings: {
      chromeAiProvider: "openai",
      chromeAiApiKey: "test-key",
    },
  });

  processor.callAI = async (prompt) => {
    capturedPrompt = prompt;
    return JSON.stringify({
      answers: [{ question: "Fact check?", answer: "External fact." }],
    });
  };

  const capture = {
    url: "https://example.com/test",
    title: "Test",
    content: "Content",
    sourceType: "webpage",
  };

  const outWithin = await processor.askFollowUp(capture, ["Fact check?"], [], "within");
  assert.equal(outWithin[0].scope, "within");
  assert.ok(capturedPrompt.includes("- Grounding:"));

  const outBeyond = await processor.askFollowUp(capture, ["Fact check?"], [], "beyond");
  assert.equal(outBeyond[0].scope, "beyond");
  assert.equal(capturedPrompt.includes("- Grounding:"), false);
  assert.ok(capturedPrompt.includes("Global Mode"));
});



test('Stage 1 generates timestamped mind maps without chapter-map fields', async () => {
  const processor = new AIProcessor({ settings: { chromeAiProvider: 'openai', chromeAiApiKey: 'test-key' } });
  processor.callAI = async prompt => {
    assert.ok(!prompt.includes('chapterMap'));
    assert.ok(!prompt.includes('isLongForm'));
    assert.ok(prompt.includes('never invent timestamps'));
    return JSON.stringify({ titleVerdict: 'Verdict', coreSummary: [], mindMap: [
      { name: 'Topic', time: '[12:34]', children: [{ name: 'Detail', time: '01:02:03' }] },
      { name: 'Invalid', time: '12:99' },
      { name: 'No timestamp' },
    ] });
  };
  const result = await processor.analyzeContent({ url: 'https://example.com/video', title: 'Test', sourceType: 'video', content: '[12:34] Topic\n[01:02:03] Detail' });
  assert.equal(result.mindMap[0].time, '12:34');
  assert.equal(result.mindMap[0].children[0].time, '01:02:03');
  assert.equal('time' in result.mindMap[1], false);
  assert.equal('time' in result.mindMap[2], false);
  assert.equal('chapterMap' in result, false);
  assert.equal('isLongForm' in result, false);
});

test('Stage 1 preserves per-chunk mind-map citations in aggregation', async () => {
  const processor = new AIProcessor({ settings: { chromeAiProvider: 'openai', chromeAiApiKey: 'test-key', chunkWindowChars: 1000 } });
  let calls = 0;
  processor.callAI = async prompt => {
    calls++;
    if (prompt.includes('## Per-Part Summaries')) {
      assert.ok(prompt.includes('"time":"00:10"'));
      assert.ok(prompt.includes('"time":"10:20"'));
      assert.ok(prompt.includes('"name":"Nested evidence","time":"10:21"'));
      return JSON.stringify({ titleVerdict: 'Whole video', coreSummary: [], mindMap: [{ name: 'Combined', time: '10:20' }] });
    }
    const time = prompt.includes('[10:20]') ? '10:20' : '00:10';
    return JSON.stringify({ titleVerdict: 'Part', coreSummary: [], mindMap: [{ name: 'Topic', time, children: [{ name: 'Nested evidence', time: '10:21' }] }] });
  };
  const content = '[00:10] ' + 'a'.repeat(700) + '\n[10:20] ' + 'b'.repeat(700);
  const result = await processor.analyzeContent({ url: 'https://example.com/video', title: 'Test', sourceType: 'video', content });
  assert.equal(calls, 3);
  assert.equal(result.mindMap[0].time, '10:20');
  assert.equal('chapterMap' in result, false);
});

test('text mind-map and Q&A parsers preserve original excerpts and discussion IDs', () => {
  const processor = new NutEggAI.AIProcessor({});
  const sources = [{ ref: 'Answer by author', quote: '原文中的证据', sourceId: 'zhihu:answer-123' }];
  assert.deepEqual(processor.parseMindMap([{ name: 'Translated topic', sources }])[0].sources, sources);
  assert.deepEqual(processor.parseKeyAnswers([{ question: 'Q', answer: 'A', sources }])[0].sources, sources);
});

test('Chrome Knowledge prompt contains all 6 required rules and egg template structure', () => {
  const { PROMPTS } = NutEggAI;
  assert.ok(PROMPTS.chromeKnowledge, 'chromeKnowledge prompt template exists');
  const tpl = PROMPTS.chromeKnowledge;

  // Rule 1: Outstanding insights / reader may not know
  assert.ok(tpl.includes('Outstanding Insights') || tpl.includes('insights'));
  assert.ok(tpl.includes('reader') && tpl.includes('not'));

  // Rule 2: Contradicts common sense
  assert.ok(tpl.includes('Common Sense') || tpl.includes('common sense'));
  assert.ok(tpl.includes('counter-intuitive') || tpl.includes('contradicting'));

  // Rule 3: [concept] for knowledge that defines something
  assert.ok(tpl.includes('[concept]'));
  assert.ok(tpl.includes('definition') || tpl.includes('defines'));

  // Rule 4: [method] for actionable knowledge
  assert.ok(tpl.includes('[method]'));
  assert.ok(tpl.includes('actionable') || tpl.includes('step-by-step'));

  // Rule 5: [opinion] for subjective knowledge
  assert.ok(tpl.includes('[opinion]'));
  assert.ok(tpl.includes('subjective'));

  // Rule 6: [fact] for objective factual knowledge
  assert.ok(tpl.includes('[fact]'));
  assert.ok(tpl.includes('objective') || tpl.includes('factually true'));

  // Egg template structure: Concept -> Explanation -> Example
  assert.ok(tpl.includes('Concept Name'));
  assert.ok(tpl.includes('🎯 Example'));
});

test('Chrome mode knowledge extraction is invoked when generateKnowledgeEntries is enabled', async () => {
  const processor = new NutEggAI.AIProcessor({
    settings: { chromeAiProvider: 'openai', chromeAiApiKey: 'test-key' },
  });

  const promptCalls = [];
  processor.callAI = async (prompt) => {
    promptCalls.push(prompt);
    if (prompt.includes('Knowledge Extraction Instructions')) {
      return JSON.stringify({
        extractedEntries: [
          {
            kind: 'concept',
            content: '- [concept] **Active Inference**\n  - A theoretical framework stating the brain acts as an inference engine.\n  - 🎯 Example: Friston (2010) predictive coding models.',
            sources: [{ ref: '12:34', quote: 'prediction error minimization' }],
          },
          {
            content: '- [method] **Fine-tuning Recipe**\n  - 1. Prepare dataset.\n  - 2. Run LoRA.',
          },
          {
            content: '- [opinion] **Future of Agents**\n  - The author believes autonomous agents will replace traditional UI.',
          },
          {
            content: '- [fact] **Parameter Scaling**\n  - The model has 70 billion parameters.',
          },
        ],
      });
    }
    return JSON.stringify({
      titleVerdict: 'Verdict text',
      coreSummary: ['Takeaway 1'],
      mindMap: [],
      customQuestionAnswers: [],
    });
  };

  // Test with generateKnowledgeEntries = true
  const result = await processor.analyzeContent({
    url: 'https://example.com/test',
    title: 'Test Article',
    sourceType: 'article',
    content: 'Article content about neuroscience and AI.',
    generateKnowledgeEntries: true,
  });

  assert.equal(promptCalls.length, 3);
  assert.ok(result.extractedEntries);
  assert.equal(result.extractedEntries.length, 4);
  assert.equal(result.extractedEntries[0].kind, 'concept');
  assert.equal(result.extractedEntries[1].kind, 'method');
  assert.equal(result.extractedEntries[2].kind, 'opinion');
  assert.equal(result.extractedEntries[3].kind, 'fact');

  // Test with generateKnowledgeEntries = false
  promptCalls.length = 0;
  const resultNoKnowledge = await processor.analyzeContent({
    url: 'https://example.com/test',
    title: 'Test Article',
    sourceType: 'article',
    content: 'Article content.',
    generateKnowledgeEntries: false,
  });

  assert.equal(promptCalls.length, 2);
  assert.equal(resultNoKnowledge.extractedEntries, undefined);
});

