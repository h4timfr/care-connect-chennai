import { pageTitles } from "@/lib/page-titles";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { AlertCircle, ArrowLeft, Loader2, SearchX } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "@/lib/toast";
import { PatientShell } from "@/components/layout/PatientShell";
import {
  EmptyState,
  ErrorState,
  InfoNotice,
  Initials,
  PageLoader,
  SampleBadge,
} from "@/components/common";
import { MissingProfile } from "@/components/MissingProfile";
import { DateStrip, SlotGrid } from "@/components/SlotPicker";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useProtectedRoute } from "@/hooks/useProtectedRoute";
import { addDays, isoDate } from "@/lib/format";
import { Trans, useI18n, type MessageKey } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import {
  SLOT_GONE_ERRORS,
  PriorBookingRecorded,
  cachePatientAppointment,
  describeBookingError,
  getBookingRequest,
  isCurrentBookingOwner,
} from "@/lib/supabase/appointments";
import { describeDataError } from "@/lib/supabase/errors";
import { bookableClinicIds, useDoctorAvailability } from "@/lib/supabase/queries";
import { cn } from "@/lib/utils";
import type { Appointment } from "@/lib/types";

interface BookSearch {
  date?: string | undefined;
  time?: string | undefined;
  clinicId?: string | undefined;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

/** A real calendar date in yyyy-mm-dd form (rejects 2099-13-45, 2026-02-30, ...). */
function isCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
const MAX_REASON_LENGTH = 500;
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function readBookingRequestId(storageKey: string) {
  try {
    const value = sessionStorage.getItem(storageKey);
    return value && REQUEST_ID_PATTERN.test(value) ? value : null;
  } catch {
    return null;
  }
}

function rememberBookingRequestId(storageKey: string, requestId: string) {
  try {
    // Keep only an opaque identifier in this tab. The reason and selection never enter storage.
    sessionStorage.setItem(storageKey, requestId);
  } catch {
    // The in-memory ID still protects retries until the tab reloads.
  }
}

function forgetBookingRequestId(storageKey: string, requestId: string) {
  try {
    if (sessionStorage.getItem(storageKey) === requestId) sessionStorage.removeItem(storageKey);
  } catch {
    // Storage may be disabled or cleared while submitting.
  }
}

export const Route = createFileRoute("/book/$doctorId")({
  // TanStack Router merges validated values over the raw URL search, so a key left out here would
  // keep its raw, unvalidated value. Every key is therefore returned, as undefined when invalid.
  validateSearch: ({ date, time, clinicId }: Record<string, unknown>): BookSearch => ({
    date: typeof date === "string" && isCalendarDate(date) ? date : undefined,
    time: typeof time === "string" && TIME_PATTERN.test(time) ? time : undefined,
    clinicId: typeof clinicId === "string" && clinicId ? clinicId : undefined,
  }),
  head: () => ({ meta: [{ title: pageTitles.booking }] }),
  component: BookAppointment,
});

function BookAppointment() {
  const { doctorId } = Route.useParams();
  const search = Route.useSearch();
  const { loading: authLoading, user } = useProtectedRoute();
  const {
    doctorById,
    clinicById,
    patient,
    isLoadingPatient,
    patientError,
    refetchPatient,
    catalog,
  } = useApp();
  const { t, fmt } = useI18n();

  if (authLoading || !user) {
    return (
      <PatientShell>
        <PageLoader label={authLoading ? undefined : t("common.redirectingToSignIn")} />
      </PatientShell>
    );
  }

  const doctor = doctorById(doctorId);

  if (isLoadingPatient || (!doctor && catalog.isLoading)) {
    return (
      <PatientShell>
        <PageLoader />
      </PatientShell>
    );
  }

  if (patientError || (!doctor && catalog.error)) {
    return (
      <PatientShell>
        <ErrorState
          title={t("book.loadError")}
          message={t(describeDataError(patientError ?? catalog.error))}
          onRetry={patientError ? refetchPatient : catalog.refetch}
        />
      </PatientShell>
    );
  }

  if (!patient) {
    return (
      <PatientShell>
        <MissingProfile action="book" />
      </PatientShell>
    );
  }

  if (!doctor) {
    return (
      <PatientShell>
        <EmptyState
          icon={SearchX}
          title={t("doctor.notFoundTitle")}
          description={t("doctor.notFoundBody")}
          action={
            <Button asChild variant="outline" size="sm">
              <Link to="/discover">{t("common.findDoctors")}</Link>
            </Button>
          }
        />
      </PatientShell>
    );
  }

  const clinics = bookableClinicIds(doctor)
    .map((id) => clinicById(id))
    .filter((c): c is NonNullable<typeof c> => Boolean(c));

  return (
    <PatientShell>
      <div className="mx-auto max-w-2xl space-y-6">
        <Link
          to="/doctors/$doctorId"
          params={{ doctorId: doctor.id }}
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />{" "}
          {t("book.backTo", { name: doctor.name })}
        </Link>

        <h1 className="font-display text-2xl font-bold">{t("book.title")}</h1>

        <section className="surface-card flex items-center gap-4 p-5">
          <Initials name={doctor.name} className="h-14 w-14 text-lg" />
          <div className="min-w-0">
            <h2 className="font-display text-lg font-semibold [overflow-wrap:anywhere]" dir="auto">
              {doctor.name}
            </h2>
            <p className="text-sm text-primary">{fmt.specialty(doctor.specialtyId)}</p>
            {doctor.isSample ? <SampleBadge className="mt-1" /> : null}
          </div>
        </section>

        {clinics.length ? (
          <BookingForm
            key={`${user.id}:${doctor.id}`}
            ownerId={user.id}
            doctorId={doctor.id}
            fee={doctor.consultationFee}
            clinics={clinics}
            initial={search}
          />
        ) : (
          <InfoNotice className="text-sm">
            <Trans
              k="book.notAccepting"
              values={{
                name: doctor.name,
                link: (
                  <Link
                    to="/doctors/$doctorId"
                    params={{ doctorId: doctor.id }}
                    className="font-medium text-foreground underline underline-offset-2"
                  >
                    {t("book.doctorsProfile")}
                  </Link>
                ),
              }}
            />
          </InfoNotice>
        )}
      </div>
    </PatientShell>
  );
}

function BookingForm({
  ownerId,
  doctorId,
  fee,
  clinics,
  initial,
}: {
  ownerId: string;
  doctorId: string;
  fee: number;
  clinics: { id: string; name: string; address: string }[];
  initial: BookSearch;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { bookAppointment } = useApp();
  const [clinicId, setClinicId] = useState(
    clinics.some((c) => c.id === initial.clinicId) ? initial.clinicId! : clinics[0]!.id,
  );
  const [date, setDate] = useState(() => {
    const now = new Date();
    const today = isoDate(now);
    const lastDay = isoDate(addDays(now, 13));
    return initial.date && initial.date >= today && initial.date <= lastDay ? initial.date : today;
  });
  const [time, setTime] = useState(() => {
    const now = new Date();
    return (!initial.clinicId || initial.clinicId === clinicId) &&
      (!initial.date || (initial.date >= isoDate(now) && initial.date <= isoDate(addDays(now, 13))))
      ? (initial.time ?? "")
      : "";
  });
  const [reason, setReason] = useState("");
  const [editingSlot, setEditingSlot] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [priorAppointmentId, setPriorAppointmentId] = useState<string | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const pendingRequest = useRef<string | null>(null);
  const timeHeading = useRef<HTMLHeadingElement>(null);
  const storageKey = `careconnect.booking-request:${ownerId}:${doctorId}`;

  const openAppointment = useCallback(
    async (appointment: Appointment, requestId: string) => {
      if (
        !mounted.current ||
        appointment.doctorId !== doctorId ||
        !(await isCurrentBookingOwner(ownerId)) ||
        !mounted.current
      ) {
        return false;
      }
      forgetBookingRequestId(storageKey, requestId);
      pendingRequest.current = null;
      cachePatientAppointment(queryClient, ownerId, appointment);
      // Back shouldn't return to a form for an appointment that now exists.
      void navigate({
        to: "/appointments/$appointmentId",
        params: { appointmentId: appointment.id },
        replace: true,
      });
      return true;
    },
    [doctorId, navigate, ownerId, queryClient, storageKey],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const requestId = readBookingRequestId(storageKey);
    if (!requestId) return;
    let cancelled = false;
    pendingRequest.current = requestId;
    setRecovering(true);
    void getBookingRequest(ownerId, requestId)
      .then(async (appointment) => {
        if (cancelled) return;
        if (!appointment || !(await openAppointment(appointment, requestId))) {
          if (!cancelled) setError("bookingError.outcomeUnknown");
        }
      })
      .catch(() => {
        if (!cancelled) setError("bookingError.outcomeUnknown");
      })
      .finally(() => {
        if (!cancelled) setRecovering(false);
      });
    return () => {
      cancelled = true;
    };
  }, [openAppointment, ownerId, storageKey]);
  const { t, fmt } = useI18n();
  useEffect(() => {
    if (editingSlot) timeHeading.current?.focus();
  }, [editingSlot]);

  const clinic = clinics.find((c) => c.id === clinicId);
  const availability = useDoctorAvailability(doctorId, clinicId, date);
  const slotAvailable =
    availability.data?.some(
      (slot) => slot.available && slot.slot_time === (time.length === 5 ? `${time}:00` : time),
    ) === true;
  const selectedAvailable = !availability.isFetching && !availability.isError && slotAvailable;
  const compactReview =
    !editingSlot &&
    !!initial.clinicId &&
    !!initial.date &&
    clinicId === initial.clinicId &&
    date === initial.date &&
    !!time &&
    !availability.isError &&
    (availability.isPending || slotAvailable);

  const selectClinic = (id: string) => {
    setClinicId(id);
    setTime("");
    setError(null);
  };
  const selectDate = (d: string) => {
    setDate(d);
    setTime("");
    setError(null);
  };

  const confirm = async () => {
    if (inFlight.current || recovering || !selectedAvailable) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    setPriorAppointmentId(null);
    const existingRequestId = pendingRequest.current;
    const requestId = existingRequestId ?? crypto.randomUUID();
    pendingRequest.current = requestId;
    rememberBookingRequestId(storageKey, requestId);
    try {
      const appointment = await bookAppointment({
        requestId,
        doctorId,
        clinicId,
        date,
        time,
        reason: reason.trim(),
      });
      if (await openAppointment(appointment, requestId)) {
        if (appointment.status === "pending") toast.success(t("book.requested"));
      }
    } catch (err) {
      if (!mounted.current) return;
      if (err instanceof PriorBookingRecorded) {
        if (!(await isCurrentBookingOwner(ownerId)) || !mounted.current) return;
        forgetBookingRequestId(storageKey, requestId);
        pendingRequest.current = null;
        cachePatientAppointment(queryClient, ownerId, err.appointment);
        setPriorAppointmentId(err.appointment.id);
        return;
      }
      const key = describeBookingError(err);
      setError(key);
      if (!existingRequestId && key !== "bookingError.outcomeUnknown") {
        forgetBookingRequestId(storageKey, requestId);
        pendingRequest.current = null;
      }
      if (SLOT_GONE_ERRORS.includes(key)) {
        setTime("");
        void availability.refetch();
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setSubmitting(false);
    }
  };

  return (
    <fieldset
      disabled={submitting || recovering}
      aria-label={t("book.title")}
      className="min-w-0 space-y-6"
    >
      {!compactReview && clinics.length > 1 ? (
        <section className="surface-card space-y-3 p-5" aria-labelledby="clinic-heading">
          <h2 id="clinic-heading" className="font-medium">
            {t("book.clinic")}
          </h2>
          <div role="radiogroup" aria-labelledby="clinic-heading" className="grid gap-2">
            {clinics.map((c) => (
              <label
                key={c.id}
                className={cn(
                  "cursor-pointer rounded-lg border p-3 text-start text-sm transition-colors focus-within:ring-2 focus-within:ring-ring",
                  c.id === clinicId ? "border-primary bg-primary-soft/50" : "hover:bg-muted",
                )}
              >
                <input
                  className="sr-only"
                  type="radio"
                  name="booking-clinic"
                  checked={c.id === clinicId}
                  onChange={() => selectClinic(c.id)}
                />
                <span className="block font-medium">{c.name}</span>
                <span className="block text-muted-foreground">{c.address}</span>
              </label>
            ))}
          </div>
        </section>
      ) : null}

      {!compactReview ? (
        <section
          className="surface-card min-w-0 space-y-4 p-4 sm:p-5"
          aria-labelledby="time-heading"
        >
          <div>
            <h2 id="time-heading" className="font-medium" tabIndex={-1} ref={timeHeading}>
              {t("book.dateTime")}
            </h2>
            {clinic && clinics.length === 1 ? (
              <p className="text-sm text-muted-foreground">
                {clinic.name} · {clinic.address}
              </p>
            ) : null}
          </div>
          <DateStrip value={date} onChange={selectDate} />
          <SlotGrid
            doctorId={doctorId}
            clinicId={clinicId}
            date={date}
            value={time}
            onChange={(t) => {
              setTime(t);
              setError(null);
            }}
          />
        </section>
      ) : null}

      <section
        className="surface-card min-w-0 space-y-4 p-4 sm:p-5"
        aria-labelledby="summary-heading"
        data-tour-target="patient-book"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="summary-heading" className="font-display font-semibold">
            {t("book.review")}
          </h2>
          {compactReview ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-auto min-h-9 whitespace-normal"
              onClick={() => setEditingSlot(true)}
            >
              {t("book.changeSlot")}
            </Button>
          ) : null}
        </div>
        <dl className="grid gap-3 text-sm sm:grid-cols-3">
          {clinic ? (
            <div>
              <dt className="text-muted-foreground">{t("book.clinic")}</dt>
              <dd className="font-medium [overflow-wrap:anywhere]" dir="auto">
                {clinic.name}
              </dd>
            </div>
          ) : null}
          <div>
            <dt className="text-muted-foreground">{t("book.when")}</dt>
            <dd className="font-medium">
              {time && (selectedAvailable || compactReview)
                ? t("common.dateAtTime", { date: fmt.longDate(date), time: fmt.timeIst(time) })
                : t("book.chooseTime")}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t("book.fee")}</dt>
            <dd className="font-medium">{fmt.inr(fee)}</dd>
          </div>
        </dl>
        {compactReview && availability.isFetching ? (
          <p role="status" className="text-sm text-muted-foreground">
            {t("slots.checking")}
          </p>
        ) : null}

        <div className="space-y-2">
          <Label htmlFor="reason">{t("book.reasonLabel")}</Label>
          <Textarea
            id="reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={MAX_REASON_LENGTH}
            rows={2}
            placeholder={t("book.reasonPlaceholder")}
            aria-describedby="reason-hint"
          />
          <p id="reason-hint" className="text-xs text-muted-foreground">
            {t("book.reasonHint", { count: reason.length, max: MAX_REASON_LENGTH })}
          </p>
        </div>

        {error ? (
          <div
            role="alert"
            className="flex gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <p>{t(error)}</p>
          </div>
        ) : null}
        {priorAppointmentId ? (
          <div role="alert" className="space-y-1 rounded-lg border p-3 text-sm">
            <p>{t("bookingError.priorRecorded")}</p>
            <Link
              to="/appointments/$appointmentId"
              params={{ appointmentId: priorAppointmentId }}
              className="font-medium underline"
            >
              {t("appointment.viewDetails")}
            </Link>
          </div>
        ) : null}

        <Button
          size="lg"
          className="w-full"
          disabled={!selectedAvailable || submitting || recovering}
          onClick={confirm}
        >
          {submitting || recovering ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          ) : null}
          {recovering ? t("slots.checking") : submitting ? t("book.requesting") : t("book.request")}
        </Button>
        <p className="text-center text-xs text-muted-foreground">{t("book.noPayment")}</p>
      </section>
    </fieldset>
  );
}
