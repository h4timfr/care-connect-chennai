import { enablePatientContact, fakeAccessToken, ids, PROJECT_REF } from "./support/mock-backend";
import { expect, test } from "./support/fixtures";

const bookingRpc = "/rest/v1/rpc/book_appointment_with_request";
const resultRpc = "/rest/v1/rpc/get_booking_request";
const bookingUrl = `/book/${ids.doctorVerified}`;
const appointmentUrl = new RegExp(`/appointments/${ids.appointment}$`);
const unknown = "We couldn't verify whether your request was received.";

for (const mode of [true, "empty"] as const) {
  test(`a committed booking with an ${mode === "empty" ? "empty" : "aborted"} response resolves to the exact appointment without retrying the write`, async ({
    page,
    backend,
  }) => {
    const mock = await backend({ loseBookingResponse: mode });
    enablePatientContact(mock.state, ids.clinicA, true);
    await page.goto(bookingUrl);
    await page.getByRole("button", { name: "6:30 PM" }).click();
    await page.getByRole("button", { name: "Request appointment" }).click();
    await expect(page).toHaveURL(appointmentUrl);
    await expect(page.getByText("Awaiting confirmation").first()).toBeVisible();
    const writes = mock.callsTo("POST", bookingRpc);
    const reads = mock.callsTo("POST", resultRpc);
    expect(writes).toHaveLength(1);
    expect(reads).toHaveLength(1);
    expect(writes[0]?.body).toMatchObject({
      p_request_id: (reads[0]?.body as { p_request_id: string }).p_request_id,
    });
    expect(mock.state.appointments).toHaveLength(1);
  });
}

test("an unresolved booking keeps the same request ID on an explicit retry", async ({
  page,
  backend,
}) => {
  const mock = await backend({
    bookResult: { status: 503, body: { message: "Synthetic gateway error" } },
  });
  enablePatientContact(mock.state, ids.clinicA, true);
  await page.goto(bookingUrl);
  await page.getByRole("button", { name: "6:30 PM" }).click();
  const submit = page.getByRole("button", { name: "Request appointment" });
  await submit.click();
  await expect(page.getByRole("alert")).toContainText(unknown);
  await expect(page.getByText(/^Appointment requested/)).toHaveCount(0);
  expect(mock.state.appointments).toHaveLength(0);
  expect(mock.callsTo("POST", bookingRpc)).toHaveLength(1);

  mock.state.bookResult = null;
  await submit.click();
  await expect(page).toHaveURL(appointmentUrl);
  const writes = mock.callsTo("POST", bookingRpc);
  expect(writes).toHaveLength(2);
  expect(writes[1]?.body).toEqual(writes[0]?.body);
  expect(mock.state.appointments).toHaveLength(1);
});

test("changed details cannot be reported as a success for the earlier booking", async ({
  page,
  backend,
}) => {
  const mock = await backend({ loseBookingResponse: true });
  enablePatientContact(mock.state, ids.clinicA, true);
  await page.route(`**${resultRpc}`, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto(bookingUrl);
  await page.getByRole("button", { name: "6:30 PM" }).click();
  const reason = page.getByLabel("Reason for visit (optional)");
  const submit = page.getByRole("button", { name: "Request appointment" });
  await reason.fill("First synthetic reason");
  await submit.click();
  await expect(page.getByRole("alert")).toContainText(unknown);
  expect(mock.state.appointments).toHaveLength(1);

  await reason.fill("Changed synthetic reason");
  await submit.click();
  const notice = page.getByRole("alert");
  await expect(notice).toContainText("Your earlier request was received.");
  await expect(notice.getByRole("link", { name: "View details" })).toHaveAttribute(
    "href",
    `/appointments/${ids.appointment}`,
  );
  await expect(page).toHaveURL(new RegExp(`${bookingUrl}$`));
  await expect(page.getByText(/^Appointment requested/)).toHaveCount(0);
  expect(mock.state.appointments).toHaveLength(1);
});

test("reloading after a lost booking response recovers the committed appointment using only the stored ID", async ({
  page,
  backend,
}) => {
  const mock = await backend({ loseBookingResponse: true });
  enablePatientContact(mock.state, ids.clinicA, true);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let checks = 0;
  await page.route(`**${resultRpc}`, async (route) => {
    if (++checks === 1) {
      await gate;
    } else {
      await route.fallback();
    }
  });

  try {
    await page.goto(bookingUrl);
    await page.getByRole("button", { name: "6:30 PM" }).click();
    await page.getByLabel("Reason for visit (optional)").fill("Synthetic private reason");
    const firstCheck = page.waitForRequest(`**${resultRpc}`);
    await page.getByRole("button", { name: "Request appointment" }).click();
    const request = await firstCheck;
    const id = (request.postDataJSON() as { p_request_id: string }).p_request_id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const storageKey = `careconnect.booking-request:${ids.user}:${ids.doctorVerified}`;
    const stored = await page.evaluate((key) => sessionStorage.getItem(key), storageKey);
    expect(stored).toBe(id);
    expect(mock.state.appointments).toHaveLength(1);

    await page.reload();
    await expect(page).toHaveURL(appointmentUrl);
    const reads = mock.callsTo("POST", resultRpc);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.body).toEqual({ p_request_id: id });
    expect(mock.callsTo("POST", bookingRpc)).toHaveLength(1);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), storageKey)).toBeNull();
  } finally {
    release();
  }
});

test("a pending booking response cannot redirect a replacement account", async ({
  page,
  backend,
}) => {
  const mock = await backend();
  enablePatientContact(mock.state, ids.clinicA, true);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${bookingRpc}`, async (route) => {
    await gate;
    await route.fallback();
  });
  const replacement = "00000000-0000-4000-8000-000000000055";
  const email = "replacement-booking@test.invalid";
  const authKey = `sb-${PROJECT_REF}-auth-token`;
  try {
    await page.goto(bookingUrl);
    await page.getByRole("button", { name: "6:30 PM" }).click();
    const requested = page.waitForRequest(`**${bookingRpc}`);
    await page.getByRole("button", { name: "Request appointment" }).click();
    const original = await requested;
    const bearer = original.headers()["authorization"]?.split(".")[1] ?? "";
    expect(JSON.parse(Buffer.from(bearer, "base64url").toString())).toMatchObject({
      sub: ids.user,
    });
    mock.state.patients = [];
    await page.evaluate(
      ({ key, id, email, accessToken }) => {
        const session = JSON.parse(localStorage.getItem(key)!);
        session.access_token = accessToken;
        session.user = { ...session.user, id, email };
        localStorage.setItem(key, JSON.stringify(session));
        const channel = new BroadcastChannel(key);
        channel.postMessage({ event: "SIGNED_IN", session });
        channel.close();
      },
      { key: authKey, id: replacement, email, accessToken: fakeAccessToken(replacement, email) },
    );
    const response = page.waitForResponse(`**${bookingRpc}`);
    release();
    expect((await response).ok()).toBe(true);
    await expect(page.getByRole("heading", { name: "Patient profile not found" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${bookingUrl}$`));
    await expect(page.getByText(/^Appointment requested/)).toHaveCount(0);
    expect(mock.callsTo("POST", bookingRpc)).toHaveLength(1);
    expect(mock.callsTo("POST", resultRpc)).toHaveLength(0);
  } finally {
    release();
  }
});
