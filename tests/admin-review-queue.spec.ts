import { expect, test } from "./support/fixtures";

const queues = [
  {
    name: "Clinic applications",
    table: "provider_applications",
    nameField: "clinic_name",
    reviewRpc: "admin_review_provider_application",
  },
  {
    name: "Doctor applications",
    table: "doctor_applications",
    nameField: "full_name",
    reviewRpc: "admin_review_doctor_application",
  },
];

for (const queue of queues) {
  test(`${queue.name} keeps older submitted rows visible before loading recent history`, async ({
    page,
    backend,
  }) => {
    await backend({ platformAdmin: true });
    const pendingName = "Older application still awaiting review";
    const recentName = "Most recent resolved application";
    const rows = Array.from({ length: 201 }, (_, index) => ({
      id: `application-${index}`,
      [queue.nameField]:
        index === 200 ? pendingName : index === 0 ? recentName : `Resolved ${index}`,
      status: index === 200 ? "submitted" : "rejected",
      created_at: new Date(Date.UTC(2026, 0, 2, 10, -index)).toISOString(),
      contact_role: "owner",
      specialty_id: "general",
      consultation_fee: null,
    }));

    const requests: { status: string | null; limit: string | null }[] = [];
    await page.route(
      (url) =>
        url.origin === "https://careconnect-test.invalid" &&
        url.pathname === `/rest/v1/${queue.table}`,
      async (route) => {
        const request = route.request();
        if (request.method() !== "GET") return route.fallback();
        const params = new URL(request.url()).searchParams;
        const status = params.get("status");
        const limit = params.get("limit");
        requests.push({ status, limit });
        const matches =
          status === "eq.submitted" ? rows.filter((row) => row.status === "submitted") : rows;
        const offset = Number(params.get("offset") ?? 0);
        await route.fulfill({
          json: limit === null ? matches : matches.slice(offset, offset + Number(limit)),
          headers: {
            "access-control-allow-origin": "*",
            "access-control-expose-headers": "content-range",
            "content-range": `*/${matches.length}`,
          },
        });
      },
    );

    await page.goto("/admin");
    const tab = page.getByRole("tab", { name: queue.name });
    await tab.click();
    const panel = page.getByRole("tabpanel", { name: queue.name });
    await expect(tab).toHaveAccessibleDescription("Awaiting review: 1");
    await expect(panel.getByRole("heading", { name: pendingName })).toBeVisible();
    await expect(panel.getByRole("heading", { name: recentName })).toHaveCount(0);
    expect(requests).toEqual([{ status: "eq.submitted", limit: "200" }]);

    await panel.getByRole("button", { name: "Show all" }).click();
    await expect(panel.getByRole("heading", { name: recentName })).toBeVisible();
    await expect(tab).toHaveAccessibleDescription("Awaiting review: 1");
    expect(requests).toEqual([
      { status: "eq.submitted", limit: "200" },
      { status: null, limit: "200" },
    ]);
    await panel.getByRole("button", { name: "Next", exact: true }).click();
    await expect(panel.getByRole("heading", { name: pendingName })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Next", exact: true })).toBeDisabled();

    await panel.getByRole("button", { name: "Show only open" }).click();
    await expect(panel.getByRole("heading", { name: pendingName })).toBeVisible();
    await expect(panel.getByRole("heading", { name: recentName })).toHaveCount(0);
  });

  test(`${queue.name} paginates 201 submitted applications with tied timestamps`, async ({
    page,
    backend,
  }) => {
    await backend({ platformAdmin: true });
    const rows = Array.from({ length: 201 }, (_, index) => ({
      id: `application-${String(index).padStart(3, "0")}`,
      [queue.nameField]: `Pending application ${index}`,
      status: "submitted",
      created_at: "2026-01-02T10:00:00.000Z",
      contact_role: "owner",
      specialty_id: "general",
      consultation_fee: null,
    }));
    const offsets: number[] = [];
    let removed = false;
    let exhausted = 0;
    await page.route(`**/rest/v1/rpc/${queue.reviewRpc}`, (route) => {
      expect(route.request().postDataJSON()).toMatchObject({
        p_application_id: "application-000",
        p_approve: false,
      });
      removed = true;
      return route.fulfill({ json: null });
    });
    await page.route(
      (url) =>
        url.origin === "https://careconnect-test.invalid" &&
        url.pathname === `/rest/v1/${queue.table}`,
      async (route) => {
        const request = route.request();
        if (request.method() !== "GET") return route.fallback();
        const params = new URL(request.url()).searchParams;
        expect(params.get("status")).toBe("eq.submitted");
        expect(params.get("order")).toBe("created_at.desc,id.desc");
        expect(request.headers()["prefer"]).toContain("count=exact");
        const offset = Number(params.get("offset") ?? 0);
        offsets.push(offset);
        const pending = removed ? rows.slice(1) : rows;
        if (offset > 0 && offset >= pending.length) {
          exhausted++;
          return route.fulfill({ status: 416, json: { code: "PGRST103" } });
        }
        await route.fulfill({
          json: [...pending].reverse().slice(offset, offset + Number(params.get("limit"))),
          headers: {
            "access-control-allow-origin": "*",
            "access-control-expose-headers": "content-range",
            "content-range": `*/${pending.length}`,
          },
        });
      },
    );

    await page.goto("/admin");
    const tab = page.getByRole("tab", { name: queue.name });
    await tab.click();
    const panel = page.getByRole("tabpanel", { name: queue.name });
    const oldest = panel.getByRole("heading", { name: "Pending application 0", exact: true });
    await expect(tab).toHaveAccessibleDescription("Awaiting review: 201");
    await expect(oldest).toHaveCount(0);
    await panel.getByRole("button", { name: "Next", exact: true }).click();
    await expect(oldest).toBeVisible();
    await expect(tab).toHaveAccessibleDescription("Awaiting review: 201");
    await expect(panel.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    await panel.getByRole("button", { name: "Back", exact: true }).click();
    await expect(
      panel.getByRole("heading", { name: "Pending application 200", exact: true }),
    ).toBeVisible();
    expect(offsets.slice(0, 2)).toEqual([0, 200]);

    await panel.getByRole("button", { name: "Next", exact: true }).click();
    await expect(oldest).toBeVisible();
    await panel.getByRole("button", { name: "Reject", exact: true }).click();
    await panel.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(tab).toHaveAccessibleDescription("Awaiting review: 200");
    await expect(
      panel.getByRole("heading", { name: "Pending application 200", exact: true }),
    ).toBeVisible();
    await expect(oldest).toHaveCount(0);
    expect(exhausted).toBe(1);
  });
}
