import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/lib/supabase/client";
import { useAuth } from "@/lib/supabase/auth";
import { providerSubmissionAuthorization } from "@/lib/supabase/provider-submission";

const stateSchema = z.object({
  role: z.enum(["admin", "clinic", "doctor", "patient"]),
  active: z.boolean(),
  available: z.boolean().optional(),
  run_id: z.string().nullable(),
  expires_at: z.string().nullable().optional(),
  clinic: z.string().optional(),
  doctor: z.string().optional(),
  slot_date: z.string().nullable().optional(),
  slot_time: z.string().nullable().optional(),
  booked: z.boolean().optional(),
  confirmed: z.boolean().optional(),
  contact_consent: z.boolean().optional(),
  messages: z.array(z.object({ id: z.number(), sender: z.string(), body: z.string() })).optional(),
});

type Command = {
  p_action:
    | "state"
    | "activate"
    | "disable"
    | "cleanup"
    | "schedule"
    | "book"
    | "confirm"
    | "consent"
    | "message";
  p_run?: string;
  p_date?: string;
  p_time?: string;
  p_consent?: boolean;
  p_body?: string;
};

async function prelaunch(accountId: string, command: Command, signal?: AbortSignal) {
  const authorization = await providerSubmissionAuthorization(accountId).catch(() => {
    throw new Error("Access unavailable.");
  });
  const request = supabase.rpc("prelaunch_test", command).setHeader("Authorization", authorization);
  if (signal) request.abortSignal(signal);
  const { data, error } = await request;
  if (error)
    throw new Error(
      error.code === "42501"
        ? "Access unavailable."
        : "Test request failed. Refresh before retrying.",
    );
  const parsed = stateSchema.safeParse(data);
  if (!parsed.success) throw new Error("Could not load the test run.");
  return parsed.data;
}

export const Route = createFileRoute("/prelaunch")({
  head: () => ({
    meta: [
      { title: "Private prelaunch test | CareConnect" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: PrivatePrelaunch,
});

function PrivatePrelaunch() {
  const { user, loading } = useAuth();
  return (
    <main id="main-content" className="mx-auto max-w-2xl space-y-5 px-4 py-8">
      <h1 className="text-2xl font-semibold">Private prelaunch test</h1>
      {loading ? (
        <p role="status">Checking access…</p>
      ) : user ? (
        <TestRun key={user.id} accountId={user.id} />
      ) : (
        <p>Sign in with an authorized test account to continue.</p>
      )}
    </main>
  );
}

function TestRun({ accountId }: { accountId: string }) {
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [draft, setDraft] = useState<{ run: string | null; text: string }>();
  const state = useQuery({
    queryKey: ["private-prelaunch", accountId],
    queryFn: ({ signal }) => prelaunch(accountId, { p_action: "state" }, signal),
    retry: false,
    refetchInterval: 5000,
    gcTime: 0,
  });
  const action = useMutation({
    mutationFn: (command: Command) => prelaunch(accountId, command),
    onSuccess: (_data, command) => {
      if (command.p_action === "message") setDraft(undefined);
    },
    onSettled: () => state.refetch(),
  });
  if (state.isPending) return <p role="status">Checking access…</p>;
  if (state.isError) return <p role="alert">{state.error.message}</p>;

  const run = state.data;
  const message = draft?.run === run.run_id ? (draft?.text ?? "") : "";
  const active = run.active && !!run.expires_at && new Date(run.expires_at).getTime() > Date.now();
  const send = (p_action: Command["p_action"], fields?: Omit<Command, "p_action" | "p_run">) => {
    if (!action.isPending)
      action.mutate({ p_action, ...(run.run_id ? { p_run: run.run_id } : {}), ...fields });
  };
  const { slot_date: slotDate, slot_time: slotTime } = run;
  const messaging = active && run.confirmed && run.contact_consent && run.role !== "admin";
  return (
    <div className="space-y-5">
      <p>Test data only. Use synthetic appointment and message content.</p>
      <p role="status">{active ? "Test run active" : "No active test run"}</p>
      {run.available === false && <p>The enrolled demo relationship is unavailable.</p>}
      {action.isError && <p role="alert">{action.error.message}</p>}
      {run.role === "admin" && (
        <div className="flex flex-wrap gap-2">
          {!run.run_id && run.available !== false && (
            <Button disabled={action.isPending} onClick={() => send("activate")}>
              Activate one-hour test run
            </Button>
          )}
          {run.active && (
            <Button disabled={action.isPending} onClick={() => send("disable")}>
              Disable test run
            </Button>
          )}
          {!run.active && run.run_id && (
            <AlertDialog key={run.run_id}>
              <AlertDialogTrigger asChild>
                <Button disabled={action.isPending}>Delete test run data</Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete this test run?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This permanently deletes the test slot, appointment and messages for this run.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={() => send("cleanup")}>
                    Confirm deletion
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      )}
      {active && run.available !== false && (
        <>
          <h2 className="text-lg font-semibold">
            {run.doctor} · {run.clinic} · Test only
          </h2>
          {run.slot_date && run.slot_time && (
            <p>
              Test slot {run.slot_date} at {run.slot_time.slice(0, 5)} Chennai time
            </p>
          )}
          {run.booked && (
            <p>
              {run.confirmed
                ? "Test appointment confirmed"
                : "Test appointment awaiting confirmation"}
            </p>
          )}
          {run.role === "clinic" && (
            <>
              {!run.booked && (
                <form
                  className="space-y-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    send("schedule", { p_date: date, p_time: time });
                  }}
                >
                  <Label htmlFor="test-date">Test consultation date</Label>
                  <Input
                    id="test-date"
                    type="date"
                    required
                    value={date}
                    onChange={(event) => setDate(event.target.value)}
                  />
                  <Label htmlFor="test-time">Start time in Chennai</Label>
                  <Input
                    id="test-time"
                    type="time"
                    required
                    step={1800}
                    value={time}
                    onChange={(event) => setTime(event.target.value)}
                  />
                  <Button disabled={action.isPending}>Save 30-minute test slot</Button>
                </form>
              )}
              {run.booked && !run.confirmed && (
                <Button disabled={action.isPending} onClick={() => send("confirm")}>
                  Confirm test appointment
                </Button>
              )}
              <Button
                variant="outline"
                disabled={action.isPending}
                onClick={() => send("consent", { p_consent: !run.contact_consent })}
              >
                {run.contact_consent ? "Withdraw test messaging consent" : "Allow test messaging"}
              </Button>
            </>
          )}
          {run.role === "patient" && slotDate && slotTime && !run.booked && (
            <Button
              disabled={action.isPending}
              onClick={() =>
                send("book", {
                  p_date: slotDate,
                  p_time: slotTime,
                })
              }
            >
              Book test slot
            </Button>
          )}
          {messaging && (
            <section className="space-y-2">
              <h3 className="font-semibold">Test conversation</h3>
              <ul>
                {run.messages?.map((entry) => (
                  <li key={entry.id} className="break-words">
                    {entry.sender} · {entry.body}
                  </li>
                ))}
              </ul>
              <form
                className="space-y-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  send("message", { p_body: message });
                }}
              >
                <Label htmlFor="test-message">Test message</Label>
                <Input
                  id="test-message"
                  required
                  maxLength={500}
                  value={message}
                  onChange={(event) => setDraft({ run: run.run_id, text: event.target.value })}
                />
                <Button disabled={action.isPending || !message.trim()}>Send test message</Button>
              </form>
            </section>
          )}
        </>
      )}
    </div>
  );
}
