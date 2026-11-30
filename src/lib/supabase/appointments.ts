import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { authSessionStorage, supabase } from "./client";
import { useAuth } from "./auth";
import { patientAppointmentsQueryKey } from "./query-keys";
import { sessionAuthorization } from "./session-authorization";
import { codeOf, describeDataError, isNetworkError, messageOf } from "./errors";
import type { Database } from "@/lib/database.types";
import { isAppointmentInPast } from "@/lib/appointment-time";
import type { Appointment, AppointmentStatus } from "@/lib/types";
import type { MessageKey } from "@/lib/i18n";

type AppointmentRow = Database["public"]["Tables"]["appointments"]["Row"];
type AppointmentListRow = Pick<
  AppointmentRow,
  | "id"
  | "doctor_id"
  | "clinic_id"
  | "patient_id"
  | "date"
  | "time"
  | "reason"
  | "status"
  | "fee"
  | "created_at"
>;

function mapAppointment(a: AppointmentListRow, patientName: string): Appointment {
  return {
    id: a.id,
    doctorId: a.doctor_id,
    clinicId: a.clinic_id,
    patientId: a.patient_id,
    patientName,
    patientPhone: "",
    date: a.date,
    time: a.time,
    reason: a.reason ?? "",
    status: a.status,
    fee: Number(a.fee),
    createdAt: a.created_at,
  };
}

export function usePatientAppointments(patientId?: string, options?: { enabled?: boolean }) {
  const { user } = useAuth();
  return useQuery({
    enabled: (options?.enabled ?? true) && !!user && !!patientId,
    queryKey: patientAppointmentsQueryKey(user?.id, patientId),
    queryFn: async () => {
      if (!patientId) return [];
      const { data, error } = await supabase
        .from("appointments")
        .select("id, doctor_id, clinic_id, patient_id, date, time, reason, status, fee, created_at")
        .eq("patient_id", patientId)
        .order("date", { ascending: false });

      if (error) throw error;
      return data.map((a) => mapAppointment(a, "You"));
    },
  });
}

export function useClinicAppointments(clinicIds: string[], options?: { enabled?: boolean }) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["appointments", "clinic", user?.id, clinicIds],
    enabled: (options?.enabled ?? true) && !!user && clinicIds.length > 0,
    queryFn: async () => {
      if (clinicIds.length === 0) return [];
      const { data, error } = await supabase
        .from("appointments")
        .select(
          "id, doctor_id, clinic_id, patient_id, date, time, reason, status, fee, created_at, patients ( full_name )",
        )
        .in("clinic_id", clinicIds)
        .order("date", { ascending: false });

      if (error) throw error;
      return data.map((a) => mapAppointment(a, a.patients?.full_name ?? ""));
    },
  });
}

/** Maps the booking RPC's validation exceptions to messages a patient can act on. */
export function describeBookingError(error: unknown): MessageKey {
  if (error instanceof BookingOutcomeUnknown) return "bookingError.outcomeUnknown";
  if (isNetworkError(error)) return describeDataError(error);
  const message = messageOf(error);
  const code = codeOf(error);

  if (code === "23505" || /no longer available|not available|overlap/i.test(message)) {
    return "bookingError.slotTaken";
  }
  if (/not currently active or verified/i.test(message)) return "bookingError.notBookable";
  if (/in the past/i.test(message)) return "bookingError.past";
  if (/horizon exceeds/i.test(message)) return "bookingError.horizon";
  if (/exceeds 500 characters/i.test(message)) return "bookingError.reasonTooLong";
  if (/Rate Limit Exceeded/i.test(message)) return "bookingError.rateLimit";
  if (/Only registered patients/i.test(message)) return "bookingError.notPatient";
  if (code || message) return describeDataError(error);
  return "bookingError.generic";
}

/** Booking failures after which the chosen time should be cleared. */
export const SLOT_GONE_ERRORS: readonly MessageKey[] = [
  "bookingError.slotTaken",
  "bookingError.past",
];

export interface BookingRequest {
  requestId: string;
  doctorId: string;
  clinicId: string;
  date: string;
  time: string;
  reason: string;
}

class BookingOutcomeUnknown extends Error {}

export class PriorBookingRecorded extends Error {
  constructor(readonly appointment: Appointment) {
    super("An earlier booking was recorded for this request ID.");
  }
}

export async function isCurrentBookingOwner(ownerId: string) {
  if (authSessionStorage) return authSessionStorage.matchesOwner(ownerId);
  try {
    await sessionAuthorization(supabase.auth, ownerId);
    return true;
  } catch {
    return false;
  }
}

export async function getBookingRequest(ownerId: string, requestId: string) {
  const authorization = await sessionAuthorization(supabase.auth, ownerId);
  const { data, error } = await supabase
    .rpc("get_booking_request", { p_request_id: requestId })
    .setHeader("Authorization", authorization)
    .abortSignal(AbortSignal.timeout(8_000))
    .retry(false)
    .maybeSingle();
  if (error) throw error;
  return data ? mapAppointment(data, "You") : null;
}

export function cachePatientAppointment(
  queryClient: QueryClient,
  ownerId: string,
  appointment: Appointment,
) {
  // Keep an already-loaded list truthful while its owner-scoped query revalidates.
  queryClient.setQueryData<Appointment[]>(
    patientAppointmentsQueryKey(ownerId, appointment.patientId),
    (previous) =>
      previous ? [appointment, ...previous.filter((a) => a.id !== appointment.id)] : previous,
  );
}

export function useBookAppointment() {
  const queryClient = useQueryClient();

  return useMutation({
    // The RPC derives the patient from auth.uid(), looks up the authoritative fee and validates the
    // slot against the clinic schedule, so only the selection is sent from the browser.
    mutationFn: async (request: BookingRequest & { ownerId: string }) => {
      const authorization = await sessionAuthorization(supabase.auth, request.ownerId);
      const { data, error, status } = await supabase
        .rpc("book_appointment_with_request", {
          p_request_id: request.requestId,
          p_doctor_id: request.doctorId,
          p_clinic_id: request.clinicId,
          p_date: request.date,
          p_time: request.time,
          p_reason: request.reason,
        })
        .setHeader("Authorization", authorization)
        .abortSignal(AbortSignal.timeout(20_000))
        .retry(false);
      if (!error && data?.id && data.patient_id) return mapAppointment(data, "You");
      const conflicting = codeOf(error) === "22023";
      const ambiguous = status === 0 || status >= 500 || (status >= 200 && status < 300);
      if (!ambiguous && !conflicting) throw error;

      // A read can prove a prior commit after a lost or incomplete acknowledgment.
      const recovered = await getBookingRequest(request.ownerId, request.requestId).catch(
        () => null,
      );
      if (!recovered) throw new BookingOutcomeUnknown();
      if (
        conflicting ||
        recovered.doctorId !== request.doctorId ||
        recovered.clinicId !== request.clinicId ||
        recovered.date !== request.date ||
        recovered.time.slice(0, 5) !== request.time.slice(0, 5) ||
        recovered.reason !== request.reason
      ) {
        throw new PriorBookingRecorded(recovered);
      }
      return recovered;
    },
    onSettled: (_data, _error, request) => {
      // Success or failure, the slot grid for this doctor/date may be stale now.
      queryClient.invalidateQueries({ queryKey: ["availability", request.doctorId] });
      queryClient.invalidateQueries({ queryKey: ["appointments"] });
    },
  });
}

/** True once the appointment's local date and time in India have passed. */
export function isPastAppointment(appointment: Appointment) {
  return isAppointmentInPast(appointment.date, appointment.time);
}

/**
 * Patients may cancel pending or confirmed visits (as the check_appointment_update trigger
 * allows), but only while the visit is still ahead of them.
 */
export function isCancellable(appointment: Appointment) {
  return (
    (appointment.status === "pending" || appointment.status === "confirmed") &&
    !isPastAppointment(appointment)
  );
}

export function describeCancelError(error: unknown): MessageKey {
  const message = messageOf(error);
  if (
    /terminal|only cancel|may cancel only|cannot cancel appointments in the past/i.test(message)
  ) {
    return "appointment.cannotCancel";
  }
  return describeDataError(error);
}

/** Messages for clinic-side status changes rejected by the check_appointment_update trigger. */
export function describeStatusError(error: unknown): MessageKey {
  const message = messageOf(error);
  if (/Terminal states|can only be|cannot/i.test(message)) {
    return "clinicAppointments.statusChanged";
  }
  return describeDataError(error);
}

export function useCancelAppointment() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await supabase
        .from("appointments")
        .update({ status: "cancelled" })
        .eq("id", id)
        .select("doctor_id")
        .single();

      if (error) throw error;
      return data;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["appointments"] });
      queryClient.invalidateQueries({ queryKey: ["availability", data.doctor_id] });
    },
  });
}

export function useUpdateAppointmentStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      id,
      status,
      clinicId,
    }: {
      id: string;
      status: AppointmentStatus;
      clinicId: string;
    }) => {
      const { data, error } = await supabase
        .from("appointments")
        .update({ status })
        .eq("id", id)
        .eq("clinic_id", clinicId) // enforce clinic ownership implicitly
        .select("doctor_id")
        .single();

      if (error) throw error;
      return data;
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["appointments"] });
    },
    onSuccess: (data) => {
      // Declining or cancelling frees the slot; confirming changes nothing for others, but the
      // slot grid reflects every active status, so refresh it either way.
      queryClient.invalidateQueries({ queryKey: ["availability", data.doctor_id] });
    },
  });
}
