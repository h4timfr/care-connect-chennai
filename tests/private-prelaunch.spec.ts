import { expect, test } from "./support/fixtures";

const runId = "00000000-0000-4000-8000-000000006880";
const summary = {
  active: true,
  run_id: runId,
  expires_at: "2099-01-01T00:00:00Z",
  doctor: "Synthetic Demo Doctor",
  clinic: "Synthetic Demo Clinic",
};
const endpoint = "**/rest/v1/rpc/prelaunch_test";
const sendEndpoint = "**/rest/v1/rpc/prelaunch_send_test_message";
const privateMessage = {
  ...summary,
  role: "doctor",
  confirmed: true,
  contact_consent: true,
  messages: [{ id: 1, sender: "clinic", body: "Synthetic protected note" }],
};

test("an open tab hides private data when an authorization refresh stalls", async ({
  page,
  backend,
}) => {
  await backend();
  let stall = false;
  await page.route(endpoint, (route) =>
    stall ? Promise.resolve() : route.fulfill({ json: privateMessage }),
  );
  await page.goto("/prelaunch");
  const note = page.getByText("clinic · Synthetic protected note");
  await expect(note).toBeVisible();
  stall = true;
  await expect(page.getByText("Rechecking access…")).toBeVisible({ timeout: 12_000 });
  await expect(note).toHaveCount(0);
});

test("a restored tab revalidates authorization before showing private data", async ({
  page,
  backend,
}) => {
  await backend();
  let restored = false;
  let finishRead = () => {};
  const allowDenial = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  await page.route(endpoint, async (route) => {
    if (!restored) return route.fulfill({ json: privateMessage });
    await allowDenial;
    return route.fulfill({ status: 403, json: { code: "42501" } });
  });
  await page.goto("/prelaunch");
  const note = page.getByText("clinic · Synthetic protected note");
  await expect(note).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })),
  );
  await expect(note).toHaveCount(0);
  restored = true;
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
  await expect(note).toHaveCount(0);
  await expect(page.getByText("Checking access…")).toBeVisible();
  finishRead();
  await expect(page.getByRole("alert")).toHaveText("Access unavailable.");
  await expect(note).toHaveCount(0);
});

test("signed-out visitors cannot load test data", async ({ page, backend }) => {
  await backend({}, { signedIn: false });
  let calls = 0;
  await page.route(endpoint, (route) => {
    calls++;
    return route.abort();
  });
  await page.goto("/prelaunch");
  await expect(
    page.getByText("Sign in with an authorized test account to continue."),
  ).toBeVisible();
  expect(calls).toBe(0);
});

test("an unlisted session sees no provider or actions", async ({ page, backend }) => {
  await backend();
  await page.route(endpoint, (route) =>
    route.fulfill({
      status: 403,
      json: { code: "42501", message: "Prelaunch access unavailable." },
    }),
  );
  await page.goto("/prelaunch");
  await expect(page.getByRole("alert")).toHaveText("Access unavailable.");
  await expect(page.getByRole("button", { name: /activate|booking|test slot/i })).toHaveCount(0);
});

test("platform admin can activate, disable and clean up the exact run", async ({
  page,
  backend,
}) => {
  await backend();
  let active = false;
  let run: string | null = null;
  await page.route(endpoint, async (route) => {
    const request = route.request();
    expect(request.headers()["authorization"]).toMatch(/^Bearer /);
    const command = request.postDataJSON();
    if (command.p_action === "activate") {
      run = runId;
      active = true;
    }
    if (command.p_action === "disable" || command.p_action === "cleanup") {
      expect(command.p_run).toBe(runId);
      active = false;
      if (command.p_action === "cleanup") run = null;
    }
    await route.fulfill({ json: { ...summary, role: "admin", active, run_id: run } });
  });
  await page.goto("/prelaunch");
  await page.getByRole("button", { name: "Activate one-hour test run" }).click();
  await expect(page.getByRole("heading", { name: /synthetic demo doctor/i })).toBeVisible();
  await page.getByRole("button", { name: "Disable test run" }).click();
  await page.getByRole("button", { name: "Delete test run data" }).click();
  await page.getByRole("button", { name: "Confirm deletion" }).click();
  await expect(page.getByRole("button", { name: "Activate one-hour test run" })).toBeVisible();
});

test("clinic sets hours, confirms, then grants separate messaging consent", async ({
  page,
  backend,
}) => {
  await backend();
  let slot = {};
  let confirmed = false;
  let contact = false;
  await page.route(endpoint, async (route) => {
    const request = route.request().postDataJSON();
    if (request.p_action !== "state") expect(request.p_run).toBe(runId);
    if (request.p_action === "schedule") {
      expect(request).toMatchObject({ p_date: "2099-01-01", p_time: "10:00" });
      slot = { slot_date: request.p_date, slot_time: request.p_time, booked: true };
    }
    if (request.p_action === "confirm") confirmed = true;
    if (request.p_action === "consent") contact = request.p_consent;
    await route.fulfill({
      json: { ...summary, ...slot, role: "clinic", confirmed, contact_consent: contact },
    });
  });
  await page.goto("/prelaunch");
  await page.getByLabel("Test consultation date").fill("2099-01-01");
  await page.getByLabel("Start time in Chennai").fill("10:00");
  await page.getByRole("button", { name: "Save 30-minute test slot" }).click();
  await page.getByRole("button", { name: "Confirm test appointment" }).click();
  await expect(page.getByText("Test appointment confirmed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Test conversation" })).toHaveCount(0);
  await page.getByRole("button", { name: "Allow test messaging" }).click();
  await expect(page.getByRole("heading", { name: "Test conversation" })).toBeVisible();
});

test("patient selects the test slot and messages only after confirmation and consent", async ({
  page,
  backend,
}) => {
  await backend();
  let booked = false;
  let confirmed = false;
  let sent = false;
  await page.route(sendEndpoint, (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      p_run: runId,
      p_body: "Synthetic test message",
      p_request_id: expect.any(String),
    });
    sent = true;
    return route.fulfill({ json: { ...summary, role: "patient" } });
  });
  await page.route(endpoint, async (route) => {
    const request = route.request().postDataJSON();
    if (request.p_action === "book") {
      expect(request).toMatchObject({ p_run: runId, p_date: "2099-01-01", p_time: "10:00:00" });
      booked = true;
    }
    await route.fulfill({
      json: {
        ...summary,
        role: "patient",
        slot_date: "2099-01-01",
        slot_time: "10:00:00",
        booked,
        confirmed,
        contact_consent: confirmed,
        messages: sent ? [{ id: 1, sender: "patient", body: "Synthetic test message" }] : [],
      },
    });
  });
  await page.goto("/prelaunch");
  await page.getByRole("button", { name: "Book test slot" }).click();
  await expect(page.getByText("Test appointment awaiting confirmation")).toBeVisible();
  await expect(page.getByLabel("Test message")).toHaveCount(0);
  confirmed = true;
  await page.getByLabel("Test message").fill("Synthetic test message", { timeout: 10000 });
  await page.getByRole("button", { name: "Send test message" }).click();
  await expect(page.getByText("patient · Synthetic test message")).toBeVisible();
});

test("a private test message retry retains its intent ID after a lost response", async ({
  page,
  backend,
}) => {
  await backend();
  const body = "Synthetic lost-ack test message";
  const messages: { id: number; sender: string; body: string }[] = [];
  const requests: string[] = [];
  const currentState = () => ({
    ...summary,
    role: "patient",
    confirmed: true,
    contact_consent: true,
    messages,
  });
  await page.route(endpoint, (route) => route.fulfill({ json: currentState() }));
  await page.route(sendEndpoint, (route) => {
    const command = route.request().postDataJSON();
    expect(command).toMatchObject({ p_run: runId, p_body: body });
    const id = String(command.p_request_id);
    expect(id).toMatch(/^[a-f0-9-]{36}$/i);
    if (!requests.includes(id)) messages.push({ id: messages.length + 1, sender: "patient", body });
    requests.push(id);
    return requests.length === 1 ? route.abort() : route.fulfill({ json: currentState() });
  });
  await page.goto("/prelaunch");
  const input = page.getByLabel("Test message");
  const send = page.getByRole("button", { name: "Send test message" });
  await input.fill(body);
  await send.click();
  await expect(page.getByRole("alert")).toContainText("Test request failed");
  await expect(input).toHaveValue(body);
  await send.click();
  await expect(input).toHaveValue("");
  await expect(page.getByText(`patient · ${body}`)).toHaveCount(1);
  expect(requests).toEqual([requests[0], requests[0]]);

  await input.fill(body);
  await send.click();
  await expect(page.getByText(`patient · ${body}`)).toHaveCount(2);
  expect(requests[2]).not.toBe(requests[0]);
});

test("doctor sees the confirmed booking and loses UI access after revocation", async ({
  page,
  backend,
}) => {
  await backend();
  let revoked = false;
  await page.route(endpoint, (route) =>
    revoked
      ? route.fulfill({ status: 403, json: { code: "42501" } })
      : route.fulfill({
          json: {
            ...summary,
            role: "doctor",
            booked: true,
            confirmed: true,
            contact_consent: true,
            messages: [{ id: 1, sender: "clinic", body: "Synthetic test message" }],
          },
        }),
  );
  await page.goto("/prelaunch");
  await expect(page.getByText("Test appointment confirmed")).toBeVisible();
  await expect(page.getByText("clinic · Synthetic test message")).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm test appointment" })).toHaveCount(0);
  revoked = true;
  await expect(page.getByRole("alert")).toHaveText("Access unavailable.", { timeout: 10000 });
  await expect(page.getByText("clinic · Synthetic test message")).toHaveCount(0);
});

test("a new run never restores an unsent message from the previous run", async ({
  page,
  backend,
}) => {
  await backend();
  let currentRun = runId;
  await page.route(endpoint, (route) =>
    route.fulfill({
      json: {
        ...summary,
        run_id: currentRun,
        role: "doctor",
        booked: true,
        confirmed: true,
        contact_consent: true,
      },
    }),
  );
  await page.goto("/prelaunch");
  await page.getByLabel("Test message").fill("Previous run draft");
  currentRun = "00000000-0000-4000-8000-000000006881";
  await expect(page.getByLabel("Test message")).toHaveValue("", { timeout: 10000 });
  await expect(page.getByRole("button", { name: "Send test message" })).toBeDisabled();
});

test("admin can disable an outstanding run after its demo link becomes unavailable", async ({
  page,
  backend,
}) => {
  await backend();
  let active = true;
  await page.route(endpoint, async (route) => {
    const command = route.request().postDataJSON();
    if (command.p_action === "disable") {
      expect(command.p_run).toBe(runId);
      active = false;
    }
    await route.fulfill({ json: { ...summary, role: "admin", available: false, active } });
  });
  await page.goto("/prelaunch");
  await expect(page.getByText("The enrolled demo relationship is unavailable.")).toBeVisible();
  await expect(page.getByRole("heading", { name: /synthetic demo doctor/i })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete test run data" })).toHaveCount(0);
  await page.getByRole("button", { name: "Disable test run" }).click();
  await expect(page.getByRole("button", { name: "Delete test run data" })).toBeVisible();
});
