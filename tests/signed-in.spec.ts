import {
  appointmentRow,
  conversationRow,
  defaultState,
  enablePatientContact,
  fakeAccessToken,
  ids,
  mockBackend,
  PROJECT_REF,
  TEST_EMAIL,
  TEST_NAME,
} from "./support/mock-backend";
import { expect, test } from "./support/fixtures";

// Signed-in flows against a fully mocked backend (see tests/support/mock-backend.ts). No request
// in this file reaches a real Supabase project.

test.describe("Patient account", () => {
  test("header and profile show the signed-in patient", async ({ page, backend }) => {
    await backend();
    await page.goto("/profile");
    await expect(page.getByRole("heading", { name: TEST_NAME })).toBeVisible();
    await expect(page.getByText(TEST_EMAIL).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Your profile" })).toBeVisible();
    // Not a clinic member: no portal link.
    await expect(page.getByRole("link", { name: "Clinic portal" })).toHaveCount(0);
  });

  test("patients can edit their own details; empty values are not invented", async ({
    page,
    backend,
  }) => {
    const mock = await backend();
    await page.goto("/profile");
    await expect(page.getByText("Not provided").first()).toBeVisible();
    await page.getByRole("button", { name: "Edit" }).click();
    await expect(page.getByLabel("Gender")).toHaveValue("");
    await page.getByLabel("Full name").fill("Test Patient Updated");
    await page.getByLabel("Date of birth").fill("1990-04-12");
    await page.getByLabel("Area").fill("Velachery");
    await page.getByRole("button", { name: "Save details" }).click();
    await expect(page.getByText("Your details have been saved.")).toBeVisible();
    await expect(page.getByText("12 April 1990")).toBeVisible();
    const patch = mock.callsTo("PATCH", "/rest/v1/patients").at(-1);
    expect(patch?.body).toEqual({
      full_name: "Test Patient Updated",
      date_of_birth: "1990-04-12",
      gender: null,
      area: "Velachery",
      preferred_language: null,
    });
    expect(patch?.search).toContain(`id=eq.${ids.patient}`);
    expect(mock.callsTo("PATCH", "/rest/v1/users")).toEqual([]);
  });

  test("missing patient profile is explained, not faked", async ({ page, backend }) => {
    const mock = await backend({ patients: [] });
    await page.goto("/profile");
    await expect(page.getByText("Patient profile not found")).toBeVisible();
    await page.goto(`/book/${ids.doctorVerified}`);
    await expect(page.getByText("Patient profile not found")).toBeVisible();
    // The browser never tries to create a profile row itself.
    expect(mock.callsTo("POST", "/rest/v1/patients")).toEqual([]);
  });

  test("profile load failure is an error, not a missing profile", async ({ page, backend }) => {
    await backend({ patients: "error" });
    await page.goto("/profile");
    await expect(page.getByText("We couldn't load your profile")).toBeVisible();
    await expect(page.getByText("Patient profile not found")).toHaveCount(0);
  });

  test("sign out clears private data and protects routes again", async ({ page, backend }) => {
    const mock = await backend({ appointments: [appointmentRow()] });
    await page.goto("/appointments");
    await expect(page.getByText("Dr. Verified Tester").first()).toBeVisible();
    await page.goto("/profile");
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login/);
    expect(mock.callsTo("POST", "/auth/v1/logout").length).toBe(1);
    expect(
      await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("sb-"))),
    ).toEqual([]);
    await page.goto("/appointments");
    await expect(page).toHaveURL(/\/login\?redirect=%2Fappointments$/);
    await expect(page.getByText("Dr. Verified Tester")).toHaveCount(0);
  });
});

test.describe("Discover request efficiency", () => {
  test("an unfiltered visit loads doctors and clinics once each", async ({ page, backend }) => {
    const mock = await backend({}, { signedIn: false });
    await page.goto("/discover");
    await expect(page.getByText("Dr. Verified Tester")).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(mock.callsTo("GET", "/rest/v1/doctors")).toHaveLength(1);
    expect(mock.callsTo("GET", "/rest/v1/clinics")).toHaveLength(1);

    // Sorting alone re-orders the same rows without another request.
    await page.getByLabel("Sort by").selectOption("fee_desc");
    await page.waitForLoadState("networkidle");
    expect(mock.callsTo("GET", "/rest/v1/doctors")).toHaveLength(1);
  });

  test("a search is one doctors request and one clinics request, with no waterfall", async ({
    page,
    backend,
  }) => {
    const mock = await backend({}, { signedIn: false });
    await page.goto("/discover");
    await expect(page.getByText("Dr. Verified Tester")).toBeVisible();
    await page.fill("#discover-search", "adyar");
    await expect.poll(() => mock.callsTo("GET", "/rest/v1/doctors").length).toBe(2);
    await page.waitForLoadState("networkidle");
    expect(mock.callsTo("GET", "/rest/v1/clinics")).toHaveLength(2);
    expect(mock.callsTo("GET", "/rest/v1/clinic_doctors")).toEqual([]);
    // Clinic matches still resolve to doctors: Test Clinic A is in Adyar.
    const search = mock.callsTo("GET", "/rest/v1/doctors").at(-1)?.search ?? "";
    expect(decodeURIComponent(search)).toContain(`id.in.(${ids.doctorVerified})`);
  });

  test("a direct search link never shows unfiltered results first", async ({ page, backend }) => {
    const seen = new Set<string>();
    await backend(
      { doctorSearch: [defaultState().doctors[0]!], doctorSearchDelayMs: 1200 },
      { signedIn: false },
    );
    await page.exposeFunction("recordDoctor", (name: string) => seen.add(name));
    await page.addInitScript(() => {
      new MutationObserver(() => {
        for (const h of document.querySelectorAll('[role="tabpanel"] article h3')) {
          (window as unknown as { recordDoctor: (n: string) => void }).recordDoctor(
            h.textContent ?? "",
          );
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto("/discover?q=verified");
    await expect(page.getByText("1 doctor matches your search.")).toBeVisible();
    expect([...seen]).toEqual(["Dr. Verified Tester"]);
  });
});

test.describe("Discover URL state", () => {
  test("filters and sort survive a reload and are shareable", async ({ page, backend }) => {
    const mock = await backend({}, { signedIn: false });
    await page.goto("/discover");
    await expect(page.getByText("Dr. Verified Tester")).toBeVisible();
    await page.getByRole("button", { name: "Female" }).click();
    const englishFilter = page
      .getByRole("group", { name: "Language spoken" })
      .getByRole("button", { name: "English", exact: true });
    await englishFilter.click();
    await page.getByLabel("Sort by").selectOption("experience");
    await expect(page).toHaveURL(/gender=female/);
    await expect(page).toHaveURL(/lang=English/);
    await expect(page).toHaveURL(/sort=experience/);

    await page.reload();
    await expect(page.getByRole("button", { name: "Female" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(englishFilter).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByLabel("Sort by")).toHaveValue("experience");
    const search = decodeURIComponent(mock.callsTo("GET", "/rest/v1/doctors").at(-1)?.search ?? "");
    expect(search).toContain("gender=eq.female");
    expect(search).toContain("languages=cs.{English}");
    expect(search).toContain("order=experience_years.desc,name.asc");

    await page.getByRole("button", { name: "Reset" }).click();
    await expect(page).not.toHaveURL(/gender=|lang=/);
    await expect(page).toHaveURL(/sort=experience/);
  });

  test("invalid filter values in the URL are ignored", async ({ page, backend }) => {
    const mock = await backend({}, { signedIn: false });
    await page.goto(
      "/discover?gender=robot&lang=English%29%2Cid.neq.0&fee=-5&exp=9999&sort=price.desc&specialty=nope",
    );
    await expect(page.getByText("Dr. Verified Tester")).toBeVisible();
    await page.waitForLoadState("networkidle");
    // Nothing valid remained, so no filtered request was made at all.
    expect(mock.callsTo("GET", "/rest/v1/doctors")).toHaveLength(1);
    await expect(page.getByLabel("Sort by")).toHaveValue("name");
    await expect(page.getByRole("button", { name: "All specialties" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("invalid booking parameters in the URL never reach the slots RPC", async ({
    page,
    backend,
  }) => {
    const mock = await backend();
    enablePatientContact(mock.state, ids.clinicA, true);
    for (const query of ["date=garbage&time=25:99&clinicId=x", "date=2099-02-30&time=12:60"]) {
      await page.goto(`/book/${ids.doctorVerified}?${query}`);
      await expect(page.getByRole("button", { name: "9:30 AM" })).toBeVisible();
      const body = mock.callsTo("POST", "/rest/v1/rpc/get_doctor_slots").at(-1)?.body as
        Record<string, string> | undefined;
      expect(body?.["p_date"]).toMatch(/^20\d{2}-\d{2}-\d{2}$/);
      expect(body?.["p_date"]).not.toBe("2099-02-30");
      expect(body?.["p_clinic_id"]).toBe(ids.clinicA);
      await expect(page.getByText("Choose a time above")).toBeVisible();
    }
  });
});

test.describe("Discover search input", () => {
  test("clearing a clinic search returns the keyboard to the search box", async ({
    page,
    backend,
  }) => {
    await backend({}, { signedIn: false });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/discover?tab=clinics&q=Adyar");
    const input = page.getByRole("searchbox");
    await expect(input).toHaveValue("Adyar");
    await input.focus();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Clear search" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await page.keyboard.type("Chennai");
    await expect(page).toHaveURL(/q=Chennai/);
    await expect(page.getByRole("tab", { name: /Clinics/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  test("user text never becomes PostgREST filter syntax", async ({ page, backend }) => {
    const mock = await backend({}, { signedIn: false });
    await page.goto("/discover");
    await expect(page.locator('[role="tabpanel"] article').first()).toBeVisible();
    const hostile = String.raw`adyar),id.neq.0,(name.ilike."*" ; drop:table\ %_* 'rao' <script>`;
    await page.fill("#discover-search", hostile);
    await expect
      .poll(() => mock.callsTo("GET", "/rest/v1/doctors").some((c) => c.search.includes("or=")))
      .toBe(true);

    const filters = mock
      .callsTo("GET", "/rest/v1/")
      .flatMap((c) => new URLSearchParams(c.search).getAll("or"));
    expect(filters.length).toBeGreaterThan(0);

    // Each OR group must consist only of conditions the app itself builds:
    //   <column>.ilike."[% ]<word>%"   (user word: letters, marks and digits only)
    //   languages|specialty_ids.cs.{<Word>}   specialty_id.in.(<ids>)   id.in.(<uuids>)
    const condition = new RegExp(
      String.raw`^(?:(?:name|area|address)\.ilike\."%? ?[\p{L}\p{M}\p{N}]+%"` +
        String.raw`|(?:languages|specialty_ids)\.cs\.\{[\p{L}\p{M}\p{N}]+\}` +
        String.raw`|specialty_id\.in\.\([a-z,]+\)` +
        String.raw`|id\.in\.\([0-9a-f,-]+\))$`,
      "u",
    );
    for (const group of filters) {
      expect(group.startsWith("(") && group.endsWith(")")).toBe(true);
      const parts = group.slice(1, -1).match(/(?:[^,"(]+|"[^"]*"|\([^)]*\))+/g) ?? [];
      for (const part of parts) expect(part).toMatch(condition);
    }
  });
});

test.describe("When doctor and clinic details fail to load", () => {
  test("pages say so instead of showing false empty states, and retry recovers", async ({
    page,
    backend,
  }) => {
    const patients = defaultState().patients as Record<string, unknown>[];
    patients[0]!["saved_doctor_ids"] = [ids.doctorVerified];
    const mock = await backend({
      patients,
      failTables: ["doctors"],
      appointments: [appointmentRow()],
    });
    mock.state.memberships = [{ clinic_id: ids.clinicA, clinics: mock.state.clinics[0] }];

    await page.goto("/profile");
    await expect(page.getByText("We couldn't load your saved doctors")).toBeVisible();
    await expect(page.getByText("You haven't saved any doctors yet")).toHaveCount(0);

    await page.goto("/appointments");
    await expect(page.getByText("some names may be missing")).toBeVisible();

    await page.goto("/clinic/doctors");
    await expect(page.getByText("We couldn't load doctors")).toBeVisible();
    await expect(page.getByText("No doctors are linked")).toHaveCount(0);

    await page.goto("/clinic");
    await expect(page.getByText("some names may be missing")).toBeVisible();

    mock.state.failTables = [];
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("some names may be missing")).toHaveCount(0);
    await page.goto("/profile");
    await expect(page.getByText("Dr. Verified Tester")).toBeVisible();
  });
});

test.describe("Public catalogue failure recovery", () => {
  test("the home page distinguishes a catalogue failure from an empty catalogue", async ({
    page,
    backend,
  }) => {
    const mock = await backend({ failTables: ["doctors"] }, { signedIn: false });
    await page.goto("/");
    await expect(page.getByRole("alert")).toContainText("We couldn't load doctors and clinics");
    await expect(page.getByText("No doctors listed yet")).toHaveCount(0);

    mock.state.failTables = [];
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("Dr. Verified Tester")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("clinic discovery distinguishes a failed load from an empty result", async ({
    page,
    backend,
  }) => {
    const mock = await backend({ failTables: ["clinics"] }, { signedIn: false });
    await page.goto("/discover?tab=clinics");
    const results = page.getByRole("tabpanel", { name: "Clinics" });
    await expect(results.getByRole("alert")).toContainText("We couldn't load clinics");
    await expect(results.getByText("No matching clinics")).toHaveCount(0);

    mock.state.failTables = [];
    await results.getByRole("button", { name: "Try again" }).click();
    await expect(results.getByText("Test Clinic A")).toBeVisible();
    await expect(results.getByRole("alert")).toHaveCount(0);
  });
});

test.describe("Saved doctors", () => {
  test("bookmark calls the toggle RPC once per click", async ({ page, backend }) => {
    const mock = await backend();
    await page.goto("/discover");
    await page.getByRole("button", { name: "Save Dr. Verified Tester" }).click();
    await expect
      .poll(() => mock.callsTo("POST", "/rest/v1/rpc/toggle_saved_doctor").length)
      .toBe(1);
    expect(mock.callsTo("POST", "/rest/v1/rpc/toggle_saved_doctor")[0]?.body).toEqual({
      p_doctor_id: ids.doctorVerified,
    });
  });
});

test.describe("Sign-in redirects", () => {
  test("returns to the original page after signing in", async ({ page, backend }) => {
    await backend({}, { signedIn: false });
    await page.goto("/appointments?tab=past");
    await expect(page).toHaveURL(/\/login\?redirect=/);
    await page.getByLabel("Email").fill(TEST_EMAIL);
    await page.getByLabel("Password", { exact: true }).fill("test-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/appointments\?tab=past$/);
  });

  for (const target of ["/\\evil.com", "//evil.com", "https://evil.com", "javascript:alert(1)"]) {
    test(`ignores unsafe redirect ${target}`, async ({ page, backend }) => {
      await backend({}, { signedIn: false });
      await page.goto(`/login?redirect=${encodeURIComponent(target)}`);
      await page.getByLabel("Email").fill(TEST_EMAIL);
      await page.getByLabel("Password", { exact: true }).fill("test-password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page).toHaveURL(/localhost:\d+\/$/);
    });
  }
});

test.describe("Auth edge cases", () => {
  test("empty or malformed input never reaches the auth server", async ({ page, backend }) => {
    const mock = await backend({}, { signedIn: false });
    await page.goto("/login");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByLabel("Email").fill("not-an-email");
    await page.getByLabel("Password", { exact: true }).fill("whatever-123");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForTimeout(300);
    expect(mock.callsTo("POST", "/auth/v1/token")).toEqual([]);
  });

  test("sign-in rate limiting is explained", async ({ page, backend }) => {
    await backend(
      {
        tokenResponse: {
          status: 429,
          body: {
            code: 429,
            error_code: "over_request_rate_limit",
            msg: "Request rate limit reached",
          },
        },
      },
      { signedIn: false },
    );
    await page.goto("/login");
    await page.getByLabel("Email").fill(TEST_EMAIL);
    await page.getByLabel("Password", { exact: true }).fill("test-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Too many attempts");
  });

  test("a weak password rejected by the server shows its rule", async ({ page, backend }) => {
    await backend(
      {
        signupResponse: {
          status: 422,
          body: {
            code: 422,
            error_code: "weak_password",
            msg: "Password is known to be weak and easy to guess, please choose a different one.",
            weak_password: { reasons: ["pwned"] },
          },
        },
      },
      { signedIn: false },
    );
    await page.goto("/login?signup=true");
    await page.getByLabel("Full name").fill(TEST_NAME);
    await page.getByLabel("Email").fill(TEST_EMAIL);
    await page.getByLabel("Password", { exact: true }).fill("password123");
    await page.getByRole("button", { name: "Create account" }).click();
    // The server says why (here: found in a breach); patients get that reason in their language.
    await expect(page.getByRole("alert")).toContainText("appeared in a data breach");
  });

  test("the email confirmation link signs the new patient in", async ({ page, backend }) => {
    await backend({}, { signedIn: false });
    const hash = new URLSearchParams({
      access_token: fakeAccessToken(),
      refresh_token: "test-refresh-token",
      expires_in: "3600",
      expires_at: String(Math.floor(Date.now() / 1000) + 3600),
      token_type: "bearer",
      type: "signup",
    });
    await page.goto(`/login#${hash}`);
    await expect(page).toHaveURL(/localhost:\d+\/$/);
    await expect(page.getByRole("link", { name: "Your profile" })).toBeVisible();
  });

  test("an expired session that can't be refreshed signs the user out", async ({
    page,
    backend,
  }) => {
    await backend(
      {
        tokenResponse: {
          status: 400,
          body: { code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" },
        },
      },
      { expiredSession: true },
    );
    await page.goto("/appointments");
    await expect(page).toHaveURL(/\/login\?redirect=%2Fappointments$/);
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  });
});

test.describe("Password reset", () => {
  test("requests a reset link without revealing whether the account exists", async ({
    page,
    backend,
  }) => {
    const mock = await backend({}, { signedIn: false });
    await page.goto("/login");
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
    await page.getByLabel("Email").fill(TEST_EMAIL);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByText(`If an account exists for ${TEST_EMAIL}`)).toBeVisible();
    const call = mock.callsTo("POST", "/auth/v1/recover").at(-1);
    expect(call?.body).toMatchObject({ email: TEST_EMAIL });
    expect(decodeURIComponent(call?.search ?? "")).toContain("/reset-password");
  });

  test("a recovery link allows choosing a new password", async ({ page, backend }) => {
    const mock = await backend({}, { signedIn: false });
    const hash = new URLSearchParams({
      access_token: fakeAccessToken(),
      refresh_token: "test-refresh-token",
      expires_in: "3600",
      expires_at: String(Math.floor(Date.now() / 1000) + 3600),
      token_type: "bearer",
      type: "recovery",
    });
    await page.goto(`/reset-password#${hash}`);
    await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();

    await page.getByLabel("New password", { exact: true }).fill("a-new-password-1");
    await page.getByLabel("Confirm new password").fill("a-different-password");
    await page.getByRole("button", { name: "Save new password" }).click();
    await expect(page.getByRole("alert")).toContainText("don't match");
    expect(mock.callsTo("PUT", "/auth/v1/user")).toEqual([]);

    await page.getByLabel("Confirm new password").fill("a-new-password-1");
    await page.getByRole("button", { name: "Save new password" }).click();
    await expect(page.getByText("Your password has been updated.")).toBeVisible();
    await expect(page).toHaveURL(/localhost:\d+\/$/);
    expect(mock.callsTo("PUT", "/auth/v1/user").at(-1)?.body).toMatchObject({
      password: "a-new-password-1",
    });
  });

  for (const change of ["before submit", "during update", "sign out during update"] as const) {
    test(`a recovery session yields to an account change ${change}`, async ({ page, backend }) => {
      const mock = await backend({}, { signedIn: false });
      const second = await page.context().newPage();
      const otherId = "00000000-0000-4000-8000-0000000000b2";
      const otherEmail = "recovery-switch@test.invalid";
      await mockBackend(second, {
        signedIn: false,
        state: { authUserId: otherId, authEmail: otherEmail },
      });
      const accessToken = fakeAccessToken();
      const hash = new URLSearchParams({
        access_token: accessToken,
        refresh_token: "test-recovery-refresh",
        expires_in: "3600",
        expires_at: String(Math.floor(Date.now() / 1000) + 3600),
        token_type: "bearer",
        type: "recovery",
      });
      const key = `sb-${PROJECT_REF}-auth-token`;
      let release = () => {};
      const pending = new Promise<void>((resolve) => (release = resolve));
      let allowLogin = () => {};
      const loginPending = new Promise<void>((resolve) => (allowLogin = resolve));
      const signsOut = change === "sign out during update";
      await second.route("**/auth/v1/token?grant_type=password", async (route) => {
        await loginPending;
        await route.fallback();
      });
      await page.route("**/auth/v1/user", async (route) => {
        if (route.request().method() === "PUT") await pending;
        await route.fallback();
      });
      await page.addInitScript(() => {
        const fetch = window.fetch;
        window.fetch = async (input, init) => {
          const response = await fetch(input, init);
          if (init?.method === "PUT" && response.url.endsWith("/auth/v1/user")) {
            const json = response.json.bind(response);
            response.json = async () => {
              const body: unknown = await json();
              setTimeout(() => sessionStorage.setItem("reset-response-read", "yes"), 0);
              return body;
            };
          }
          return response;
        };
      });
      try {
        if (!signsOut) {
          await second.goto("/login");
          await second.getByLabel("Email", { exact: true }).fill(otherEmail);
          await second.getByLabel("Password", { exact: true }).fill("synthetic-login-password-1");
          const sent = second.waitForRequest((r) => r.url().includes("grant_type=password"));
          await second.getByRole("button", { name: "Sign in", exact: true }).click();
          await sent;
        }
        await page.goto(`/reset-password#${hash}`);
        const heading = page.getByRole("heading", { name: "Choose a new password" });
        await expect(heading).toBeVisible();
        await page.getByLabel("New password", { exact: true }).fill("synthetic-new-password-1");
        await page.getByLabel("Confirm new password").fill("synthetic-new-password-1");
        const stale = await page.evaluate((storageKey) => localStorage.getItem(storageKey), key);
        if (change !== "before submit") {
          const sent = page.waitForRequest(
            (r) => r.method() === "PUT" && r.url().endsWith("/auth/v1/user"),
          );
          await page.getByRole("button", { name: "Save new password" }).click();
          expect(
            (await (await sent).headerValue("authorization")) === `Bearer ${accessToken}`,
          ).toBe(true);
        }
        if (signsOut) {
          await second.goto("/profile");
          await second.getByRole("button", { name: "Sign out" }).click();
          await expect(second).toHaveURL(/\/login/);
        } else {
          allowLogin();
          await expect(second.getByRole("link", { name: "Your profile" })).toBeVisible();
        }
        await expect(heading).toHaveCount(0);
        await page.evaluate(
          ({ key, stale }) => {
            const channel = new BroadcastChannel(key);
            channel.postMessage({
              event: "PASSWORD_RECOVERY",
              session: JSON.parse(stale ?? "null"),
            });
            channel.close();
          },
          { key, stale },
        );
        if (change !== "before submit") {
          release();
          await expect
            .poll(() => page.evaluate(() => sessionStorage.getItem("reset-response-read")))
            .toBe("yes");
        }
        await expect(heading).toHaveCount(0);
        await expect(page).toHaveURL(/\/reset-password/);
        expect(
          await page.evaluate((storageKey) => {
            const stored = localStorage.getItem(storageKey);
            return stored ? JSON.parse(stored).user.id : null;
          }, key),
        ).toBe(signsOut ? null : otherId);
        expect(mock.callsTo("PUT", "/auth/v1/user")).toHaveLength(
          change === "before submit" ? 0 : 1,
        );
      } finally {
        release();
        allowLogin();
        await second.close();
      }
    });
  }

  test("recovery waits for successful identity verification after a temporary failure", async ({
    page,
    backend,
  }) => {
    const mock = await backend({}, { signedIn: false });
    let lookups = 0;
    let allowVerification = false;
    await page.route("**/auth/v1/user", async (route) => {
      if (++lookups === 1 || allowVerification) return route.fallback();
      return route.fulfill({
        status: 503,
        json: { message: "Synthetic temporary failure" },
        headers: { "access-control-allow-origin": "*" },
      });
    });
    const hash = new URLSearchParams({
      access_token: fakeAccessToken(),
      refresh_token: "synthetic-recovery-refresh",
      expires_in: "3600",
      expires_at: String(Math.floor(Date.now() / 1000) + 3600),
      token_type: "bearer",
      type: "recovery",
    });
    await page.goto(`/reset-password#${hash}`);
    await expect.poll(() => lookups).toBeGreaterThan(1);
    const heading = page.getByRole("heading", { name: "Choose a new password" });
    await expect(heading).toHaveCount(0);
    expect(mock.callsTo("PUT", "/auth/v1/user")).toEqual([]);
    allowVerification = true;
    await expect(heading).toBeVisible();
  });

  test("an ordinary session cannot change the password here", async ({ page, backend }) => {
    const mock = await backend();
    await page.goto("/reset-password");
    await expect(page.getByRole("heading", { name: "Reset link needed" })).toBeVisible();
    await expect(page.getByLabel("New password", { exact: true })).toHaveCount(0);
    expect(mock.callsTo("PUT", "/auth/v1/user")).toEqual([]);
  });

  test("an expired link says so", async ({ page, backend }) => {
    await backend({}, { signedIn: false });
    await page.goto(
      "/reset-password#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired",
    );
    await expect(page.getByRole("heading", { name: "This link has expired" })).toBeVisible();
  });
});

test.describe("Appointments", () => {
  test("empty list is distinct from a failed load, and retry works", async ({ page, backend }) => {
    const mock = await backend({ appointments: "error" });
    await page.goto("/appointments");
    await expect(page.getByText("We couldn't load your appointments")).toBeVisible();
    await expect(page.getByText("No upcoming appointments")).toHaveCount(0);
    mock.state.appointments = [];
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("No upcoming appointments")).toBeVisible();
  });

  test("past requests can't be cancelled and say they weren't confirmed", async ({
    page,
    backend,
  }) => {
    await backend({ appointments: [appointmentRow({ date: "2020-01-06", status: "pending" })] });
    await page.goto(`/appointments/${ids.appointment}`);
    await expect(page.getByText("didn't confirm this request before its date")).toBeVisible();
    await expect(page.getByText("6 January 2020")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel appointment" })).toHaveCount(0);
  });

  test("cancelling waits for the backend and reports failures", async ({ page, backend }) => {
    const mock = await backend({ appointments: [appointmentRow()], failStatusUpdate: true });
    await page.goto("/appointments");
    await page.getByRole("button", { name: "Cancel appointment" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel appointment" }).click();
    await expect(page.getByText("This appointment can no longer be cancelled.")).toBeVisible();
    await expect(page.getByText("Appointment cancelled")).toHaveCount(0);

    mock.state.failStatusUpdate = false;
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel appointment" }).click();
    await expect(page.getByText("Appointment cancelled")).toBeVisible();
    const patch = mock.callsTo("PATCH", "/rest/v1/appointments").at(-1);
    expect(patch?.body).toEqual({ status: "cancelled" });
  });
});

test.describe("Booking", () => {
  test("a link to a taken slot cannot submit until an available time is chosen", async ({
    page,
    backend,
  }) => {
    const mock = await backend();
    enablePatientContact(mock.state, ids.clinicA, true);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    await page.goto(
      `/book/${ids.doctorVerified}?date=${today}&time=09%3A00&clinicId=${ids.clinicA}`,
    );
    const takenSlot = page.getByRole("button", { name: "9:00 AM, unavailable" });
    await expect(takenSlot).toBeDisabled();
    await expect(takenSlot).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByRole("button", { name: "Request appointment" })).toBeDisabled();
    expect(mock.callsTo("POST", "/rest/v1/rpc/book_appointment_with_request")).toHaveLength(0);
    await page.getByRole("button", { name: "9:30 AM" }).click();
    await expect(page.getByRole("button", { name: "Request appointment" })).toBeEnabled();
  });

  test("an expired date link returns to today without retaining its time", async ({
    page,
    backend,
  }) => {
    const mock = await backend();
    enablePatientContact(mock.state, ids.clinicA, true);
    await page.goto(
      `/book/${ids.doctorVerified}?date=2020-01-01&time=09%3A30&clinicId=${ids.clinicA}`,
    );
    await expect(page.getByRole("button", { name: "9:30 AM" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Request appointment" })).toBeDisabled();
    await expect(
      page.getByRole("group", { name: "Choose a date" }).locator('[aria-pressed="true"]'),
    ).toHaveCount(1);
  });

  test("pending booking keeps the submitted details fixed and allows edits after an error", async ({
    page,
    backend,
  }) => {
    const mock = await backend({
      bookResult: { status: 400, body: { code: "P0001", message: "Booking failed" } },
    });
    enablePatientContact(mock.state, ids.clinicA, true);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/rpc/book_appointment_with_request", async (route) => {
      await pending;
      await route.fallback();
    });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/book/${ids.doctorVerified}`);
    const reason = page.getByLabel("Reason for visit (optional)");
    const morning = page.getByRole("button", { name: "9:30 AM", exact: true });
    const evening = page.getByRole("button", { name: "6:30 PM", exact: true });
    const tomorrow = page.getByRole("group", { name: "Choose a date" }).getByRole("button").nth(1);
    await morning.click();
    await reason.fill("Follow-up");
    const sent = page.waitForRequest("**/rpc/book_appointment_with_request");
    await page.getByRole("button", { name: "Request appointment" }).click();
    try {
      expect((await sent).postDataJSON()).toMatchObject({
        p_time: "09:30:00",
        p_reason: "Follow-up",
      });
      await expect(reason).toBeDisabled();
      await expect(evening).toBeDisabled();
      await expect(tomorrow).toBeDisabled();
    } finally {
      release();
    }
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(reason).toHaveValue("Follow-up");
    await expect(morning).toHaveAttribute("aria-pressed", "true");
    await expect(tomorrow).toBeEnabled();
    await reason.fill("Changed reason");
    await evening.click();
    await expect(evening).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Request appointment" })).toBeEnabled();
    expect(mock.callsTo("POST", "/rest/v1/rpc/book_appointment_with_request")).toHaveLength(1);
  });

  test("books through the RPC exactly once and shows the pending request", async ({
    page,
    backend,
  }) => {
    const mock = await backend();
    enablePatientContact(mock.state, ids.clinicA, true);
    await page.goto(`/doctors/${ids.doctorVerified}`);
    await page.waitForLoadState("networkidle");
    await page.getByRole("link", { name: "Book appointment" }).click();
    await expect(page.getByRole("button", { name: "9:00 AM, unavailable" })).toBeDisabled();
    await page.getByRole("button", { name: "6:30 PM" }).click();
    await page.getByLabel("Reason for visit (optional)").fill("Follow-up");
    await page.getByRole("button", { name: "Request appointment" }).dblclick();
    await expect(page).toHaveURL(new RegExp(`/appointments/${ids.appointment}$`));
    await expect(page.getByText("Awaiting confirmation").first()).toBeVisible();

    const calls = mock.callsTo("POST", "/rest/v1/rpc/book_appointment_with_request");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({
      p_doctor_id: ids.doctorVerified,
      p_clinic_id: ids.clinicA,
      p_time: "18:30:00",
      p_reason: "Follow-up",
    });
    // The browser never inserts appointment rows directly.
    expect(mock.callsTo("POST", "/rest/v1/appointments")).toEqual([]);

    // Back skips the submitted booking form and returns to the doctor's profile.
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/doctors/${ids.doctorVerified}$`));
  });

  test("a delayed booking result does not navigate away after leaving the form", async ({
    page,
    backend,
  }) => {
    const mock = await backend();
    enablePatientContact(mock.state, ids.clinicA, true);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/rest/v1/rpc/book_appointment_with_request", async (route) => {
      await pending;
      await route.fallback();
    });

    await page.goto(`/doctors/${ids.doctorVerified}`);
    await page.getByRole("link", { name: "Book appointment" }).click();
    await page.getByRole("button", { name: "6:30 PM" }).click();
    await page.getByLabel("Reason for visit (optional)").fill("Synthetic follow-up");
    const submitted = page.waitForRequest("**/rest/v1/rpc/book_appointment_with_request");
    try {
      await page.getByRole("button", { name: "Request appointment" }).click();
      expect((await submitted).postDataJSON()).toMatchObject({ p_reason: "Synthetic follow-up" });
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`/doctors/${ids.doctorVerified}$`));
      await expect(page.getByRole("link", { name: "Book appointment" })).toBeVisible();

      const response = page.waitForResponse("**/rest/v1/rpc/book_appointment_with_request");
      release();
      expect((await response).ok()).toBe(true);
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
      );
      await expect(page).toHaveURL(new RegExp(`/doctors/${ids.doctorVerified}$`));
      await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
    } finally {
      release();
    }
  });

  test("after booking, the new appointment page never flashes 'not found'", async ({
    page,
    backend,
  }) => {
    const seen: string[] = [];
    const mock = await backend({ delays: { appointments: 800 } });
    enablePatientContact(mock.state, ids.clinicA, true);
    await page.exposeFunction("recordText", (text: string) => seen.push(text));
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (document.body?.innerText.includes("Appointment not found")) {
          (window as unknown as { recordText: (t: string) => void }).recordText("not found");
        }
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    // Visit the list first so the appointments are already cached (without the new one).
    await page.goto("/appointments");
    await expect(page.getByText("No upcoming appointments")).toBeVisible();
    await page.getByRole("link", { name: "Find doctors" }).first().click();
    await page.getByRole("link", { name: "Dr. Verified Tester" }).click();
    await page.getByRole("link", { name: "Book appointment" }).click();
    await page.getByRole("button", { name: "6:30 PM" }).click();
    await page.getByRole("button", { name: "Request appointment" }).click();
    await expect(page).toHaveURL(new RegExp(`/appointments/${ids.appointment}$`));
    await expect(page.getByText("Awaiting confirmation").first()).toBeVisible();
    expect(seen).toEqual([]);
  });

  test("a taken slot shows the RPC's reason and asks for another time", async ({
    page,
    backend,
  }) => {
    const mock = await backend({
      bookResult: {
        status: 400,
        body: {
          code: "P0001",
          message: "Validation Failed: That time slot is no longer available.",
        },
      },
    });
    enablePatientContact(mock.state, ids.clinicA, true);
    await page.goto(`/book/${ids.doctorVerified}`);
    await page.getByRole("button", { name: "9:30 AM" }).click();
    await page.getByRole("button", { name: "Request appointment" }).click();
    await expect(page.getByRole("alert")).toContainText("no longer available");
    await expect(page).toHaveURL(new RegExp(`/book/${ids.doctorVerified}`));
    await expect(page.getByRole("button", { name: "Request appointment" })).toBeDisabled();
  });

  test("unverified doctor-clinic links offer no online booking", async ({ page, backend }) => {
    const mock = await backend();
    await page.goto(`/doctors/${ids.doctorPending}`);
    await expect(page.getByText("Online booking isn't available")).toBeVisible();
    await expect(page.getByRole("link", { name: "Book appointment" })).toHaveCount(0);
    await page.goto(`/book/${ids.doctorPending}`);
    await expect(page.getByText("isn't accepting online bookings")).toBeVisible();
    expect(mock.callsTo("POST", "/rest/v1/rpc/get_doctor_slots")).toEqual([]);
  });
});

test.describe("Messages", () => {
  test("the inbox never claims to be empty while it is still loading", async ({
    page,
    backend,
  }) => {
    const seen: string[] = [];
    await backend({
      conversations: [conversationRow([{ from: "clinic", body: "Hello from the clinic" }])],
      delays: { clinic_memberships: 1200, conversations: 400 },
    });
    await page.exposeFunction("recordText", (text: string) => seen.push(text));
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (document.body?.innerText.includes("No conversations yet")) {
          (window as unknown as { recordText: (t: string) => void }).recordText("empty");
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto("/messages");
    await expect(page.getByText("Hello from the clinic")).toBeVisible();
    expect(seen).toEqual([]);
  });

  test("empty inbox is distinct from a failed load", async ({ page, backend }) => {
    const mock = await backend({ conversations: "error" });
    await page.goto("/messages");
    await expect(page.getByText("We couldn't load your messages")).toBeVisible();
    mock.state.conversations = [];
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("No conversations yet")).toBeVisible();
  });

  test("sends real messages and keeps the draft when sending fails", async ({ page, backend }) => {
    const mock = await backend({
      conversations: [conversationRow([{ from: "clinic", body: "Hello from the clinic" }])],
      failMessageInsert: true,
    });
    enablePatientContact(mock.state, ids.clinicA);
    await page.goto(`/messages?c=${ids.conversation}`);
    await expect(page.getByText("Clinic: Hello from the clinic")).toBeVisible();

    const input = page.getByLabel("Message", { exact: true });
    await input.fill("Is parking available?");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText(/Message not sent/)).toBeVisible();
    await expect(input).toHaveValue("Is parking available?");

    mock.state.failMessageInsert = false;
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(input).toHaveValue("");
    const insert = mock.callsTo("POST", "/rest/v1/messages").at(-1);
    expect(insert?.body).toMatchObject({
      conversation_id: ids.conversation,
      sender_id: ids.user,
      body: "Is parking available?",
    });
  });

  test("a newly started conversation never shows as unavailable", async ({ page, backend }) => {
    const seen: string[] = [];
    const mock = await backend({ delays: { conversations: 800 } });
    enablePatientContact(mock.state, ids.clinicA);
    await page.exposeFunction("recordText", (text: string) => seen.push(text));
    await page.addInitScript(() => {
      new MutationObserver(() => {
        const text = document.body?.innerText ?? "";
        const record = (window as unknown as { recordText: (t: string) => void }).recordText;
        if (text.includes("That conversation isn't available.")) record("unavailable");
        if (text.includes("No conversations yet")) record("empty");
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    // Visit messages first so conversations are cached (without the new one).
    await page.goto("/messages");
    await expect(page.getByText("No conversations yet")).toBeVisible();
    await page.getByRole("link", { name: "Find doctors" }).first().click();
    await page.getByRole("link", { name: "Dr. Verified Tester" }).click();
    seen.length = 0; // the first visit's empty inbox was accurate
    await page.getByRole("button", { name: "Message clinic" }).first().click();
    await expect(page).toHaveURL(new RegExp(`/messages\\?c=${ids.conversation}$`));
    await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
    expect(seen).toEqual([]);
  });

  test("a conversation created concurrently elsewhere is reused, not reported as an error", async ({
    page,
    backend,
  }) => {
    const mock = await backend({
      concurrentConversation: { ...conversationRow([]), id: "conv-created-elsewhere" },
    });
    enablePatientContact(mock.state, ids.clinicA);
    await page.goto(`/doctors/${ids.doctorVerified}`);
    await page.getByRole("button", { name: "Message clinic" }).first().click();
    await expect(page).toHaveURL(/\/messages\?c=conv-created-elsewhere$/);
    expect(mock.callsTo("POST", "/rest/v1/conversations")).toHaveLength(1);
  });

  test("message clinic from a doctor profile opens a real conversation", async ({
    page,
    backend,
  }) => {
    const mock = await backend();
    enablePatientContact(mock.state, ids.clinicA);
    await page.goto(`/doctors/${ids.doctorVerified}`);
    await page.getByRole("button", { name: "Message clinic" }).first().click();
    await expect(page).toHaveURL(new RegExp(`/messages\\?c=${ids.conversation}$`));
    const insert = mock.callsTo("POST", "/rest/v1/conversations").at(-1);
    expect(insert?.body).toMatchObject({
      clinic_id: ids.clinicA,
      patient_id: ids.patient,
      kind: "general",
    });
  });
});

const PROTECTED_ROUTES = [
  "/appointments",
  "/appointments?tab=past",
  `/appointments/${ids.appointment}`,
  "/messages",
  `/messages?c=${ids.conversation}`,
  "/profile",
  `/book/${ids.doctorVerified}`,
  `/book/${ids.doctorVerified}?date=2099-01-01&time=10:00`,
  "/clinic",
  "/clinic/appointments",
  "/clinic/calendar",
  "/clinic/patients",
  "/clinic/doctors",
  "/clinic/messages",
  "/clinic/profile",
];

test.describe("Route protection (regression for the redirect loop)", () => {
  for (const path of PROTECTED_ROUTES) {
    test(`signed out: ${path} redirects to login exactly once`, async ({ page, backend }) => {
      await backend({}, { signedIn: false });
      const navigations: string[] = [];
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) navigations.push(frame.url());
      });
      await page.goto(path);
      await expect(page).toHaveURL(/\/login\?redirect=/);
      await page.waitForTimeout(1500);
      const url = new URL(page.url());
      // Each part of the app has its own sign-in page; the portal still checks membership after it.
      expect(url.pathname).toBe(path.startsWith("/clinic") ? "/clinic/login" : "/login");
      expect(decodeURIComponent(url.searchParams.get("redirect") ?? "")).toBe(path);
      expect(navigations.filter((u) => u.includes("/login")).length).toBeLessThanOrEqual(1);
    });
  }

  for (const path of PROTECTED_ROUTES.filter((p) => p.startsWith("/clinic"))) {
    test(`signed-in non-member: ${path} shows 'No clinic access' and stays put`, async ({
      page,
      backend,
    }) => {
      await backend({ memberships: [] });
      await page.goto(path);
      await expect(
        page.getByRole("heading", { name: "Clinic access isn't enabled for this account" }),
      ).toBeVisible();
      await page.waitForTimeout(1000);
      expect(new URL(page.url()).pathname).toBe(path.split("?")[0]);
    });
  }
});

test.describe("Clinic portal", () => {
  const membership = { clinic_id: ids.clinicA, clinics: {} as Record<string, unknown> };

  test("a patient without membership gets 'No clinic access'", async ({ page, backend }) => {
    await backend({ memberships: [] });
    await page.goto("/clinic");
    await expect(
      page.getByRole("heading", { name: "Clinic access isn't enabled for this account" }),
    ).toBeVisible();
    await page.goto("/clinic/messages");
    await expect(
      page.getByRole("heading", { name: "Clinic access isn't enabled for this account" }),
    ).toBeVisible();
  });

  test("a failed membership lookup is not reported as 'No clinic access'", async ({
    page,
    backend,
  }) => {
    const mock = await backend({ memberships: "error" });
    await page.goto("/clinic");
    await expect(page.getByText("We couldn't check your clinic access")).toBeVisible();
    await expect(page.getByText("No clinic access")).toHaveCount(0);
    mock.state.memberships = [{ ...membership, clinics: mock.state.clinics[0] }];
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  });

  test("members can confirm requests; success is shown only after the save", async ({
    page,
    backend,
  }) => {
    const mock = await backend({ appointments: [appointmentRow()] });
    mock.state.memberships = [{ ...membership, clinics: mock.state.clinics[0] }];
    await page.goto("/clinic");
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

    await page.getByRole("link", { name: /Awaiting confirmation/ }).click();
    await expect(page).toHaveURL(/view=pending/);
    mock.state.failStatusUpdate = true;
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const apply = dialog.getByRole("button", { name: "Apply status change" });
    expect(mock.callsTo("PATCH", "/rest/v1/appointments")).toHaveLength(0);
    await apply.click();
    await expect(dialog.getByText("already changed")).toBeVisible();
    await expect(page.getByText("Appointment confirmed")).toHaveCount(0);

    mock.state.failStatusUpdate = false;
    await apply.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Appointment confirmed")).toBeVisible();
    expect(mock.callsTo("PATCH", "/rest/v1/appointments").at(-1)?.body).toEqual({
      status: "confirmed",
    });
  });

  test("staff in two clinics can switch between them", async ({ page, backend }) => {
    const mock = await backend({
      appointments: [
        appointmentRow({
          id: "appt-a",
          clinic_id: ids.clinicA,
          patients: { full_name: "Patient At A" },
        }),
        appointmentRow({
          id: "appt-b",
          clinic_id: ids.clinicB,
          doctor_id: ids.doctorPending,
          patients: { full_name: "Patient At B" },
        }),
      ],
    });
    mock.state.memberships = [
      { clinic_id: ids.clinicA, clinics: mock.state.clinics[0] },
      { clinic_id: ids.clinicB, clinics: mock.state.clinics[1] },
    ];
    await page.goto("/clinic/appointments");
    const picker = page.locator("#clinic-picker-sidebar");
    await expect(picker).toHaveValue(ids.clinicA);
    await expect(page.getByRole("cell", { name: "Patient At A" })).toBeVisible();
    await expect(page.getByText("Patient At B")).toHaveCount(0);

    await picker.selectOption(ids.clinicB);
    await expect(page.getByRole("cell", { name: "Patient At B" })).toBeVisible();
    await expect(page.getByText("Patient At A")).toHaveCount(0);

    await page.goto("/clinic/doctors");
    await expect(page.getByText("Dr. Pending Tester")).toBeVisible();
    await expect(page.getByText("Dr. Verified Tester")).toHaveCount(0);
    await page.reload();
    await expect(page.locator("#clinic-picker-sidebar")).toHaveValue(ids.clinicB);
  });

  test("a stored clinic choice the user isn't a member of falls back safely", async ({
    page,
    backend,
  }) => {
    const mock = await backend();
    mock.state.memberships = [{ clinic_id: ids.clinicA, clinics: mock.state.clinics[0] }];
    await page.addInitScript((clinicId) => {
      sessionStorage.setItem("careconnect.activeClinic", clinicId);
    }, ids.clinicB);
    await page.goto("/clinic/doctors");
    await expect(page.getByText("Dr. Verified Tester")).toBeVisible();
    await expect(page.getByText("Dr. Pending Tester")).toHaveCount(0);
    await expect(page.locator("#clinic-picker-sidebar")).toHaveCount(0);
  });

  test("calendar shows evening appointments", async ({ page, backend }) => {
    const mock = await backend({
      appointments: [appointmentRow({ date: todayInIndia(), status: "confirmed" })],
    });
    mock.state.memberships = [{ ...membership, clinics: mock.state.clinics[0] }];
    await page.goto("/clinic/calendar");
    await expect(page.getByText("7:30 PM")).toBeVisible();
    await expect(page.getByText(TEST_NAME)).toBeVisible();
  });
});

function todayInIndia() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}
