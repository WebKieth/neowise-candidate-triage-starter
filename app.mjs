const topics = { delivery: "Доставка", pricing: "Цена", other: "Другое" };
const manualMessage = "Нужен ручной разбор: не удалось подготовить ответ. Проверьте исходную заявку и напишите ответ самостоятельно.";

export function mount(document, request = fetch, timeoutMs = 5000) {
  const form = document.querySelector("form");
  const message = document.querySelector("#message");
  const status = document.querySelector("#status");
  const topic = document.querySelector("#topic");
  const draft = document.querySelector("#draft");
  let latestRequest = 0;
  let activeController;

  function clearResult() {
    topic.textContent = "";
    draft.textContent = "";
  }

  // Editing invalidates an answer even before the next submission.
  message.addEventListener("input", () => {
    latestRequest++;
    activeController?.abort();
    clearResult();
    status.textContent = "";
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = ++latestRequest;
    activeController?.abort();
    clearResult();
    const text = message.value.trim();
    if (!text) {
      status.textContent = "Введите текст заявки.";
      return;
    }

    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    status.textContent = "Разбираем заявку…";
    try {
      const reply = await request("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
      const result = await reply.json();
      if (id !== latestRequest) return;
      if (reply.status === 400 && result?.status === "invalid_input") {
        status.textContent = "Введите непустой текст заявки.";
        return;
      }
      if (!reply.ok || result?.status !== "ready" ||
          !Object.hasOwn(topics, result.topic) ||
          typeof result.draft !== "string" || !result.draft.trim()) {
        status.textContent = manualMessage;
        return;
      }
      topic.textContent = `Тема: ${topics[result.topic]}`;
      draft.textContent = result.draft.trim();
      status.textContent = "Черновик готов. Проверьте его перед отправкой клиенту.";
    } catch {
      if (id === latestRequest) {
        clearResult();
        status.textContent = manualMessage;
      }
    } finally {
      clearTimeout(timer);
    }
  });
}
