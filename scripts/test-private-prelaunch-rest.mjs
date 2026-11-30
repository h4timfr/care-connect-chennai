import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

// Run only inside the networkless database container created for this rehearsal.
const database = "careconnect-prelaunch-local";
const gateway = "careconnect-prelaunch-rest-local";
const image = "public.ecr.aws/supabase/postgrest:v16.2";
const dockerAsync = promisify(execFile);
const docker = (args, input) =>
  execFileSync("docker", args, { input, encoding: "utf8", timeout: 30000 }).trim();
const sql = (input, role = "postgres") =>
  docker(
    [
      "exec",
      "-i",
      "-u",
      "postgres",
      database,
      "psql",
      "-h",
      "/var/run/postgresql",
      "-U",
      role,
      "-d",
      "postgres",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    input,
  );
const [container] = JSON.parse(docker(["inspect", database]));
assert.equal(container.HostConfig.NetworkMode, "none");
assert.equal(Object.keys(container.HostConfig.PortBindings ?? {}).length, 0);
assert.match(container.Config.Image, /\/supabase\/postgres:/);
assert.equal(sql("SELECT count(*) FROM private.prelaunch_configuration;"), "0");
assert.equal(sql("SELECT count(*) FROM auth.users;"), "0");
assert.equal(sql("SELECT count(*) FROM public.users;"), "0");

const fixture = readFileSync(
  new URL("../supabase/tests/026_private_prelaunch_e2e.test.sql", import.meta.url),
  "utf8",
)
  .replace(/\r\n/g, "\n")
  .split("-- PRELAUNCH HTTP FIXTURE")[1];
assert.ok(fixture?.includes("INSERT INTO private.prelaunch_configuration"));
const password = randomBytes(20).toString("hex");
const signingKey = randomBytes(32).toString("hex");
const uid = (index) => "00000000-0000-4000-8000-00000000680" + index;
function token(index, claims = {}) {
  const data = [
    { alg: "HS256", typ: "JWT" },
    { role: "authenticated", sub: uid(index), exp: Math.floor(Date.now() / 1000) + 120, ...claims },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  return data + "." + createHmac("sha256", signingKey).update(data).digest("base64url");
}
async function rpc(index, body = {}, claims, endpoint = "prelaunch_test") {
  const args = [
    "exec",
    "-i",
    database,
    "curl",
    "--silent",
    "--show-error",
    "--max-time",
    "8",
    "--write-out",
    "\\n%{http_code}\\n%header{cache-control}",
    "-H",
    "Content-Type: application/json",
    "--data-binary",
    "@-",
    "http://127.0.0.1:3100/rpc/" + endpoint,
  ];
  if (index) args.splice(args.length - 1, 0, "-H", "Authorization: Bearer " + token(index, claims));
  const child = execFile("docker", args, { timeout: 12000 });
  const result = new Promise((resolve, reject) => {
    child.on("error", reject);
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error("Local REST request failed: " + code));
      const headerStart = output.lastIndexOf("\n");
      const statusStart = output.lastIndexOf("\n", headerStart - 1);
      try {
        resolve({
          status: Number(output.slice(statusStart + 1, headerStart)),
          value: JSON.parse(output.slice(0, statusStart)),
          cacheControl: output.slice(headerStart + 1),
        });
      } catch (error) {
        reject(error);
      }
    });
  });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(body));
  return result;
}

let gatewayId;
try {
  sql("BEGIN; " + fixture + " COMMIT;");
  sql("ALTER ROLE authenticator PASSWORD '" + password + "';", "supabase_admin");
  gatewayId = docker([
    "run",
    "-d",
    "--rm",
    "--network",
    "container:" + database,
    "--name",
    gateway,
    "-e",
    "PGRST_DB_URI=postgres://authenticator:" + password + "@127.0.0.1:5432/postgres",
    "-e",
    "PGRST_DB_SCHEMAS=public",
    "-e",
    "PGRST_DB_ANON_ROLE=anon",
    "-e",
    "PGRST_SERVER_PORT=3100",
    "-e",
    "PGRST_JWT_SECRET=" + signingKey,
    image,
    "postgrest",
  ]);
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      if ((await rpc(null)).status === 401) break;
    } catch {
      if (attempt === 19) throw new Error("Disposable PostgREST did not start");
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  assert.equal((await rpc(null)).status, 401);
  assert.equal((await rpc(5)).status, 403);
  assert.equal((await rpc(6, { p_action: "activate" })).status, 403);
  assert.equal((await rpc(4, {}, { is_anonymous: true })).status, 403);
  const activate = await rpc(1, { p_action: "activate" });
  assert.equal(activate.status, 200);
  assert.equal(activate.cacheControl, "private, no-store");
  const run = activate.value.run_id;
  const date = sql("SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date + 1;");
  const slot = { p_run: run, p_date: date, p_time: "10:00" };
  assert.equal((await rpc(2, { ...slot, p_action: "schedule" })).status, 200);
  assert.equal((await rpc(3, { ...slot, p_action: "book" })).status, 403);
  const simultaneous = await Promise.all(
    Array.from({ length: 6 }, () => rpc(4, { ...slot, p_action: "book" })),
  );
  assert.equal(simultaneous.filter((result) => result.status === 200).length, 1);
  assert.ok(
    simultaneous.filter((result) => result.status === 400 && result.value.code === "P0001")
      .length === 5,
  );
  assert.equal((await rpc(2, { p_run: run, p_action: "confirm" })).status, 200);
  assert.equal((await rpc(3)).value.confirmed, true);
  const message = { p_run: run, p_action: "message", p_body: "Synthetic test note" };
  assert.equal((await rpc(4, message)).status, 403);
  assert.equal((await rpc(2, { p_run: run, p_action: "consent", p_consent: true })).status, 200);
  assert.equal((await rpc(4, message)).status, 200);
  const doctorInbox = await rpc(3);
  assert.equal(doctorInbox.value.messages[0].body, message.p_body);
  assert.equal(doctorInbox.cacheControl, "private, no-store");
  const send = (index, payload) => rpc(index, payload, undefined, "prelaunch_send_test_message");
  const retry = {
    p_run: run,
    p_request_id: randomUUID(),
    p_body: "Synthetic note after a lost acknowledgement",
  };
  const initialSend = await send(4, retry);
  assert.equal(initialSend.status, 200);
  const retries = await Promise.all(Array.from({ length: 6 }, () => send(4, retry)));
  assert.ok(
    retries.every(
      ({ status, cacheControl }) => status === 200 && cacheControl === "private, no-store",
    ),
  );
  const messagesWithBody = async () =>
    (await rpc(4)).value.messages.filter(({ body }) => body === retry.p_body).length;
  assert.equal(await messagesWithBody(), 1);
  assert.equal((await send(4, { ...retry, p_body: "Synthetic conflicting text" })).status, 400);
  assert.equal((await send(4, { ...retry, p_request_id: randomUUID() })).status, 200);
  assert.equal(await messagesWithBody(), 2);
  assert.equal((await send(5, retry)).status, 403);
  assert.equal((await rpc(2, { p_action: "consent", p_run: run, p_consent: false })).status, 200);
  assert.equal((await send(4, retry)).status, 403);
  assert.equal((await rpc(5, { p_run: run })).status, 403);
  assert.equal((await rpc(1, { p_run: run, p_action: "disable" })).status, 200);
  assert.equal((await rpc(4, message)).status, 403);
  assert.equal((await rpc(3)).status, 403);
  assert.equal((await rpc(1, { p_run: run, p_action: "cleanup" })).status, 200);
  assert.equal(sql("SELECT count(*) FROM private.prelaunch_messages;"), "0");
  console.log(
    "PASS: real PostgREST, four roles, one of six concurrent bookings, lost-ack message retries, consent and cleanup",
  );
} finally {
  sql("ALTER ROLE authenticator PASSWORD NULL;", "supabase_admin");
  if (gatewayId) await dockerAsync("docker", ["stop", gatewayId], { timeout: 15000 });
  sql(
    "DELETE FROM private.prelaunch_configuration; DELETE FROM public.clinics WHERE id='00000000-0000-4000-8000-000000006810'; DELETE FROM public.doctors WHERE id='00000000-0000-4000-8000-000000006811'; DELETE FROM auth.users WHERE email LIKE 'prelaunch-%@example.invalid'; DELETE FROM public.users WHERE email LIKE 'prelaunch-%@example.invalid';",
  );
}
