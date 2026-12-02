import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp, triage } from "../server.mjs";
import { mount } from "../app.mjs";

const manual = { status: "manual_review", topic: null, draft: null };
const ready = { status: "ready", topic: "delivery", draft: "Ответ" };

test("HTTP API: validation, successful topics and all simulator failures", async (t) => {
  const server = createApp();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function post(body) {
    const response = await fetch(`${base}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    return { status: response.status, body: await response.json() };
  }

  for (const body of ["", "{", "null", "[]", "42", "{}", '{"text":null}',
    '{"text":5}', '{"text":[]}', '{"text":""}', '{"text":" \\n\\t " }']) {
    assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
  }
  for (const [text, topic] of [["Доставка", "delivery"], ["Цена", "pricing"], ["Здравствуйте", "other"]]) {
    const response = await post(JSON.stringify({ text }));
    assert.equal(response.status, 200);
    assert.equal(response.body.status, "ready");
    assert.equal(response.body.topic, topic);
    assert.ok(response.body.draft.trim());
  }
  for (const marker of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    await t.test(marker, async () => {
      assert.deepEqual(await post(JSON.stringify({ text: marker })), { status: 200, body: manual });
      // The server is still usable after every failure.
      assert.equal((await post('{"text":"Доставка"}')).body.status, "ready");
    });
  }
  for (const path of ["/", "/app.mjs"]) {
    assert.equal((await fetch(`${base}${path}`)).status, 200);
  }
});

test("AI deadline is 300 ms, even if the provider ignores abort", async () => {
  const start = performance.now();
  let signal;
  const result = await triage("test", (_, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  assert.deepEqual(result, manual);
  assert.ok(performance.now() - start < 800, "must not wait for provider completion");
  assert.equal(signal.aborted, true);
});

test("AI schema validation rejects incorrect JSON shapes and strips extra fields", async () => {
  for (const result of [null, [], 3, {}, { topic: "other", draft: null },
    { topic: "other", draft: 12 }, { topic: "other", draft: "\n\t " },
    { topic: "refund", draft: "Ответ" }]) {
    assert.deepEqual(await triage("test", async () => JSON.stringify(result)), manual);
  }
  assert.deepEqual(await triage("test", async () => JSON.stringify({
    topic: "delivery", draft: " Ответ ", status: "invalid_input", extra: true,
  })), ready);
});

// Minimal DOM double: run the actual page controller without dependencies.
function ui(request, timeoutMs) {
  const nodes = Object.fromEntries(["form", "#message", "#status", "#topic", "#draft"].map((key) => [
    key, {
      value: "", textContent: "", handlers: {},
      addEventListener(type, handler) { this.handlers[type] = handler; },
    },
  ]));
  mount({ querySelector: (key) => nodes[key] }, request, timeoutMs);
  return {
    nodes,
    submit(text = "Доставка") {
      nodes["#message"].value = text;
      return nodes.form.handlers.submit({ preventDefault() {} });
    },
  };
}
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("UI: empty input does not call API; success displays topic and draft", async () => {
  let calls = 0;
  const page = ui(async () => { calls++; return reply(ready); });
  await page.submit(" \n ");
  assert.equal(calls, 0);
  assert.match(page.nodes["#status"].textContent, /Введите/);
  await page.submit();
  assert.equal(page.nodes["#topic"].textContent, "Тема: Доставка");
  assert.equal(page.nodes["#draft"].textContent, "Ответ");
});

test("UI: all failure paths clear the previous draft and offer manual review", async () => {
  const failures = [
    async () => reply(manual),
    async () => { throw new Error("offline"); },
    async () => reply({}, 500),
    async () => ({ ok: true, json: async () => { throw new SyntaxError(); } }),
    async () => reply({ ...ready, draft: "  " }),
    async () => reply({ ...ready, topic: "refund" }),
  ];
  for (const failure of failures) {
    let request = async () => reply(ready);
    const page = ui((...args) => request(...args));
    await page.submit();
    assert.equal(page.nodes["#draft"].textContent, "Ответ");
    request = failure;
    const pending = page.submit();
    assert.equal(page.nodes["#draft"].textContent, "");
    await pending;
    assert.equal(page.nodes["#topic"].textContent, "");
    assert.equal(page.nodes["#draft"].textContent, "");
    assert.match(page.nodes["#status"].textContent, /ручной разбор/);
  }
});

test("UI: late success and late error cannot overwrite a newer response", async () => {
  for (const rejectOld of [false, true]) {
    const old = deferred();
    let calls = 0;
    const page = ui(async () => ++calls === 1 ? old.promise : reply(ready));
    const first = page.submit("Первый");
    await page.submit("Второй");
    const status = page.nodes["#status"].textContent;
    if (rejectOld) old.reject(new Error("late error"));
    else old.resolve(reply({ ...ready, draft: "Старый ответ" }));
    await first;
    assert.equal(page.nodes["#draft"].textContent, "Ответ");
    assert.equal(page.nodes["#status"].textContent, status);
  }
});

test("UI: editing invalidates in-flight results", async () => {
  const pending = deferred();
  const page = ui(() => pending.promise);
  const first = page.submit();
  page.nodes["#message"].handlers.input();
  pending.resolve(reply(ready));
  await first;
  assert.equal(page.nodes["#draft"].textContent, "");
  assert.equal(page.nodes["#status"].textContent, "");
});

test("UI: network timeout offers manual review", async () => {
  const page = ui((_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
  }), 10);
  await page.submit();
  assert.match(page.nodes["#status"].textContent, /ручной разбор/);
  assert.equal(page.nodes["#draft"].textContent, "");
});
