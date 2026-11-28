import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Inngest, NonRetriableError, experiment, invoke, staticSchema } from "inngest";
import { scoreMiddleware } from "inngest/experimental";
import { serve } from "inngest/node";

const client = new Inngest({ id: "elevator-receipt", middleware: [scoreMiddleware()] });
const host = process.env.BIND_HOST ?? "127.0.0.1";
if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
  if (process.env.INNGEST_DEV || !process.env.INNGEST_SIGNING_KEY || !process.env.INNGEST_EVENT_KEY) {
    throw new Error("Public serving requires Inngest Cloud keys and INNGEST_DEV to be unset.");
  }
}
const demo = new Map();
const page = readFileSync(new URL("./index.html", import.meta.url));

const acknowledgeReceipt = client.createFunction(
  { id: "acknowledge-receipt", triggers: [{ event: "elevator/receipt.lobby-copy-requested" }] },
  async ({ event, step }) => step.run("acknowledge-copy", () => ({
    desk: "lobby",
    receipt: event.data.receipt,
    status: "acknowledged",
  })),
);

const archiveReceipts = client.createFunction(
  {
    id: "archive-receipts",
    triggers: [{ event: "elevator/receipt.archive-copy-requested" }],
    batchEvents: { maxSize: 3, timeout: "8s" },
  },
  async ({ events, step }) => step.run("file-receipts-together", () => ({
    desk: "archive",
    receipts: events.map(({ data }) => data.receipt).sort(),
    status: "acknowledged",
  })),
);

const stampReceipt = client.createFunction(
  {
    id: "stamp-receipt",
    triggers: [invoke(staticSchema())],
    concurrency: [{ key: "event.data.floor", limit: 1 }],
    throttle: { limit: 2, period: "2s", burst: 1 },
    priority: { run: "event.data.expedited == true ? 120 : 0" },
  },
  async ({ event, step, group }) => {
    const { pressId, floor } = event.data;
    const timing = await step.run("apply-the-official-stamp", async () => {
      const stampingStartedAt = Date.now();
      await delay(Number(process.env.ELEVATOR_STAMP_TIME_MS ?? 750));
      return { stampingStartedAt, stampedAt: Date.now() };
    });
    const { result, variant } = await group.experiment("receipt-tone", {
      variants: {
        concise: () => step.run("write-concise-receipt", () => `Floor ${floor} button pressed.`),
        ceremonial: () => step.run("write-ceremonial-receipt", () =>
          `The esteemed elevator attendant hereby certifies that the elevator button for floor ${floor} was officially pressed.`),
      },
      select: experiment.weighted({ concise: 50, ceremonial: 50 }),
    });
    await step.score("score-receipt-display-fit", {
      name: "fits-lobby-display",
      value: result.length <= 64,
    });
    return { status: "issued", receipt: `PRESS-${pressId}`, text: result, variant, ...timing };
  },
);

const issueReceipt = client.createFunction(
  {
    id: "issue-receipt",
    triggers: [{ event: "elevator/button.pressed" }],
    debounce: { key: "event.data.pressId", period: "1s" },
    cancelOn: [{ event: "elevator/button.withdrawn", match: "data.pressId" }],
  },
  async ({ event, step }) => {
    const request = await step.run("check-building-directory", () => {
      const { floor, pressId } = event.data;
      if (!Number.isInteger(floor) || floor < 0 || floor > 8) {
        throw new NonRetriableError("The building has floors 0–8.");
      }
      if (typeof pressId !== "string" || !/^[a-zA-Z0-9-]{1,40}$/.test(pressId)) {
        throw new NonRetriableError("A valid button press ID is required.");
      }
      if (demo.get(pressId)?.status === "queued") demo.get(pressId).status = "waiting";
      return { floor, pressId, expedited: event.data.expedited === true };
    });

    const decision = await step.waitForEvent("wait-for-button-attendant", {
      event: "elevator/button.reviewed",
      match: "data.pressId",
      timeout: process.env.ELEVATOR_APPROVAL_TIMEOUT ?? "30m",
    });
    if (!decision) return { status: "expired" };
    if (decision.data.approved !== true) return { status: "declined" };

    await step.sleep("observe-ceremonial-wait", process.env.ELEVATOR_RECEIPT_DELAY ?? "10s");
    const receipt = await step.invoke("dispatch-the-stamping-office", {
      function: stampReceipt,
      data: request,
    });
    await step.sendEvent("notify-the-two-copy-desks", ["lobby", "archive"].map((desk) => ({
      name: `elevator/receipt.${desk}-copy-requested`,
      data: { receipt: receipt.receipt },
    })));
    await step.run("show-receipt-in-demo", () => {
      const entry = demo.get(request.pressId);
      if (entry) Object.assign(entry, { status: "issued", receipt: receipt.receipt, text: receipt.text, variant: receipt.variant });
    });
    return receipt;
  },
);

const handler = serve({ client, functions: [issueReceipt, stampReceipt, acknowledgeReceipt, archiveReceipts] });
function reply(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

const app = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/healthz" && request.method === "GET") {
    return reply(response, 200, { status: "ok" });
  }
  if (url.pathname === "/api/inngest") {
    return handler(request, response);
  }
  if (url.pathname === "/" && request.method === "GET") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
    return;
  }
  if (url.pathname !== "/api/demo") return reply(response, 404, { error: "Unknown route." });

  const pressId = url.searchParams.get("id");
  const entry = demo.get(pressId);
  if (request.method === "GET") {
    return entry ? reply(response, 200, entry) : reply(response, 404, { error: "Receipt not found." });
  }
  if (request.method !== "POST" || request.headers["x-elevator-demo"] !== "1") {
    return reply(response, 405, { error: "Use the demo controls." });
  }

  const action = url.searchParams.get("action");
  try {
    if (action === "press") {
      const requestedFloor = url.searchParams.get("floor");
      if (!/^[0-8]$/.test(requestedFloor ?? "")) {
        return reply(response, 400, { error: "Choose a floor from 0 to 8." });
      }
      const now = Date.now();
      for (const [id, record] of demo) if (now - record.created > 5 * 60_000) demo.delete(id);
      if (demo.size >= 25) return reply(response, 429, { error: "Demo busy. Try again in a minute." });
      const id = randomUUID();
      demo.set(id, { status: "queued", created: now });
      try {
        await client.send({ name: "elevator/button.pressed", data: { pressId: id, floor: Number(requestedFloor) } });
      } catch (error) {
        demo.delete(id);
        throw error;
      }
      return reply(response, 202, { id });
    }

    if (!entry) return reply(response, 404, { error: "Receipt not found." });
    const allowed = (action === "approve" && entry.status === "waiting")
      || (action === "withdraw" && entry.status === "approved");
    if (!allowed) return reply(response, 409, { error: "That action is no longer available." });
    const prior = entry.status;
    entry.status = "sending";
    try {
      const event = action === "approve" ? "elevator/button.reviewed" : "elevator/button.withdrawn";
      await client.send({ name: event, data: { pressId, approved: true } });
    } catch (error) {
      entry.status = prior;
      throw error;
    }
    if (entry.status === "sending") entry.status = action === "approve" ? "approved" : "withdrawal-requested";
    return reply(response, 202, entry);
  } catch {
    return reply(response, 503, { error: "The demo could not reach Inngest. Try again." });
  }
});
app.listen(Number(process.env.PORT ?? 3021), host);
