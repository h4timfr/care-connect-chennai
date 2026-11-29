import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "./client";
import { providerSubmissionAuthorization } from "./provider-submission";
import { useAuth } from "./auth";
import { APPLICATION_REVIEW_PAGE_SIZE } from "./application-review-page";
import type { Database } from "@/lib/database.types";
import type { MessageKey } from "@/lib/i18n";
import type { AppointmentStatus } from "@/lib/types";
import {
  scheduleHasBookableWindow,
  toVerificationState,
  type VerificationState,
} from "./providers";
import { writeMessage, type MessageWrite } from "./messaging";

/*
 * Doctor portal (migration 00055). An account is a doctor only when CareConnect has linked it to a
 * doctors row (doctors.user_id), which only a platform admin can do. Every read and write here is
 * authorised by RLS or a SECURITY DEFINER function scoped to auth.uid(); nothing the browser holds
 * (URL, storage, React state) can widen it.
 */

export interface MyDoctor {
  id: string;
  name: string;
  specialtyId: string;
  about: string;
  languages: string[];
  qualifications: string[];
  experienceYears: number;
  consultationFee: number;
  registrationNote: string;
  isSample: boolean;
  links: {
    clinicId: string;
    clinicName: string;
    /** clinic_doctors.verification_state, unchanged (pending / verified / rejected). */
    state: VerificationState;
    verified: boolean;
    active: boolean;
    bookingEnabled: boolean | undefined;
    hasHours: boolean;
    hasBookableHours: boolean;
  }[];
}

/** The doctor profile linked to this account, or null when the account is not a doctor. */
export function useMyDoctor(userId: string | undefined) {
  return useQuery({
    queryKey: ["my_doctor", userId],
    enabled: !!userId,
    retry: false,
    queryFn: async (): Promise<MyDoctor | null> => {
      if (!userId) return null;
      const { data, error } = await supabase
        .from("doctors")
        .select(
          "id, name, specialty_id, about, languages, qualifications, experience_years, consultation_fee, registration_note, is_demo, clinic_doctors(clinic_id, active, verification_state, clinics(name, is_demo, clinic_verification_state, is_published, booking_enabled)), doctor_schedules(clinic_id, start_time, end_time, slot_minutes)",
        )
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const clinicNames = new Map<string, string>();
      if (data.clinic_doctors.some((link) => link.active && !link.clinics)) {
        const { data: names, error: namesError } = await supabase.rpc("my_linked_clinic_names");
        if (namesError) throw namesError;
        for (const clinic of names ?? []) clinicNames.set(clinic.clinic_id, clinic.clinic_name);
      }
      const scheduledClinics = new Set(data.doctor_schedules.map((s) => s.clinic_id));
      const bookableHours = new Set(
        data.doctor_schedules
          .filter((s) => scheduleHasBookableWindow(s.start_time, s.end_time, s.slot_minutes))
          .map((s) => s.clinic_id),
      );
      return {
        id: data.id,
        name: data.name,
        specialtyId: data.specialty_id ?? "",
        about: data.about ?? "",
        languages: data.languages ?? [],
        qualifications: data.qualifications ?? [],
        experienceYears: data.experience_years,
        consultationFee: Number(data.consultation_fee),
        registrationNote: data.registration_note ?? "",
        isSample: data.is_demo,
        links: data.clinic_doctors.map((l) => ({
          clinicId: l.clinic_id,
          clinicName: l.clinics?.name ?? clinicNames.get(l.clinic_id) ?? "",
          state: toVerificationState(l.verification_state),
          verified: l.verification_state === "verified",
          active: l.active,
          bookingEnabled: l.clinics
            ? !l.clinics.is_demo &&
              l.clinics.clinic_verification_state === "verified" &&
              l.clinics.is_published &&
              l.clinics.booking_enabled
            : undefined,
          hasHours: scheduledClinics.has(l.clinic_id),
          hasBookableHours: bookableHours.has(l.clinic_id),
        })),
      };
    },
  });
}

export interface DoctorAppointment {
  id: string;
  clinicId: string;
  clinicName: string;
  date: string;
  time: string;
  status: AppointmentStatus;
  reason: string;
  patientName: string;
}

export function useDoctorAppointments(enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["doctor_appointments", user?.id],
    enabled: enabled && !!user,
    retry: false,
    queryFn: async (): Promise<DoctorAppointment[]> => {
      const { data, error } = await supabase.rpc("doctor_appointments");
      if (error) throw error;
      return (data ?? []).map((a) => ({
        id: a.id,
        clinicId: a.clinic_id,
        clinicName: a.clinic_name,
        date: a.date,
        time: a.time.slice(0, 5),
        status: a.status,
        reason: a.reason ?? "",
        patientName: a.patient_name,
      }));
    },
  });
}

export interface DoctorMessage {
  id: string;
  body: string;
  sentAt: string;
  from: "you" | "patient" | "clinic";
}

export interface DoctorConversation {
  id: string;
  clinicId: string;
  clinicName: string;
  patientName: string;
  privateAppointment?: { id: string; date: string; canSend: boolean };
  messages: DoctorMessage[];
}

export function useDoctorConversations(enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["doctor_conversations", user?.id],
    enabled: enabled && !!user,
    retry: false,
    // Doctors cannot subscribe to messages directly because RLS intentionally denies their
    // SELECT access. Refresh the scoped SECURITY DEFINER inbox while it is visible instead.
    refetchInterval: 30_000,
    queryFn: async ({ signal }): Promise<DoctorConversation[]> => {
      const { data, error } = await supabase.rpc("doctor_conversations").abortSignal(signal);
      if (error) throw error;
      return (data ?? []).map((c) => {
        const raw = Array.isArray(c.messages) ? c.messages : [];
        return {
          id: c.id,
          clinicId: c.clinic_id,
          clinicName: c.clinic_name,
          patientName: c.patient_name,
          messages: raw
            .map((m) => {
              const row = (m ?? {}) as Record<string, unknown>;
              const from = row["from"];
              return {
                id: String(row["id"] ?? ""),
                body: String(row["body"] ?? ""),
                sentAt: String(row["created_at"] ?? ""),
                from: (from === "you" || from === "patient"
                  ? from
                  : "clinic") as DoctorMessage["from"],
              };
            })
            .sort(
              (a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt) || a.id.localeCompare(b.id),
            ),
        };
      });
    },
  });
}

/** Posts as the signed-in doctor; msg_insert_doctor checks the conversation and sender. */
export function useDoctorReply() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: MessageWrite) =>
      writeMessage(input, async ({ conversationId, body, messageId }) => {
        const { data, error } = await supabase.rpc("doctor_conversations");
        if (error) throw error;
        const messages = data?.find((conversation) => conversation.id === conversationId)?.messages;
        return (
          Array.isArray(messages) &&
          messages.some(
            (message) =>
              message !== null &&
              typeof message === "object" &&
              !Array.isArray(message) &&
              message["id"] === messageId &&
              message["from"] === "you" &&
              message["body"] === body,
          )
        );
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["doctor_conversations"] }),
  });
}

export interface DoctorProfileUpdate {
  about: string;
  languages: string[];
  qualifications: string[];
  experienceYears: number;
  consultationFee: number;
}

export function useUpdateMyDoctor() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (args: { doctorId: string; update: DoctorProfileUpdate }) => {
      const { error } = await supabase
        .from("doctors")
        .update({
          about: args.update.about.trim() || null,
          languages: args.update.languages,
          qualifications: args.update.qualifications,
          experience_years: args.update.experienceYears,
          consultation_fee: args.update.consultationFee,
        })
        .eq("id", args.doctorId)
        .select("id")
        .single();
      if (error) throw error;
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["my_doctor"] }),
        queryClient.invalidateQueries({ queryKey: ["doctors"] }),
        queryClient.invalidateQueries({ queryKey: ["doctor-search"] }),
      ]),
  });
}

// ---- Doctor applications

type DoctorApplicationRow = Database["public"]["Tables"]["doctor_applications"]["Row"];
export type DoctorApplicationInput = Database["public"]["Tables"]["doctor_applications"]["Insert"];
export type DoctorApplicationStatus = DoctorApplicationRow["status"];

export interface DoctorApplication {
  id: string;
  fullName: string;
  specialtyId: string;
  qualifications: string;
  registration: string;
  experienceYears: number;
  consultationFee: number | null;
  clinicId: string | null;
  clinicName: string;
  clinicNote: string;
  contactPhone: string;
  contactEmail: string;
  message: string;
  status: DoctorApplicationStatus;
  reviewNote: string;
  createdAt: string;
}

const DOCTOR_APPLICATION_SELECT =
  "id, full_name, specialty_id, qualifications, registration_council, registration_number, experience_years, consultation_fee, clinic_id, clinic_note, contact_phone, contact_email, message, status, review_note, created_at, clinic:clinics(name)" as const;

type DoctorApplicationListRow = Pick<
  DoctorApplicationRow,
  | "id"
  | "full_name"
  | "specialty_id"
  | "qualifications"
  | "registration_council"
  | "registration_number"
  | "experience_years"
  | "consultation_fee"
  | "clinic_id"
  | "clinic_note"
  | "contact_phone"
  | "contact_email"
  | "message"
  | "status"
  | "review_note"
  | "created_at"
>;

function mapDoctorApplication(
  row: DoctorApplicationListRow & { clinic?: { name: string } | { name: string }[] | null },
): DoctorApplication {
  const clinic = Array.isArray(row.clinic) ? row.clinic[0] : row.clinic;
  return {
    id: row.id,
    fullName: row.full_name,
    specialtyId: row.specialty_id,
    qualifications: row.qualifications,
    registration: `${row.registration_council} ${row.registration_number}`,
    experienceYears: row.experience_years,
    consultationFee: row.consultation_fee === null ? null : Number(row.consultation_fee),
    clinicId: row.clinic_id,
    clinicName: clinic?.name ?? "",
    clinicNote: row.clinic_note ?? "",
    contactPhone: row.contact_phone,
    contactEmail: row.contact_email,
    message: row.message ?? "",
    status: row.status,
    reviewNote: row.review_note ?? "",
    createdAt: row.created_at,
  };
}

export function useMyDoctorApplications(userId: string | undefined) {
  return useQuery({
    queryKey: ["doctor_applications", "mine", userId],
    enabled: !!userId,
    retry: false,
    queryFn: async () => {
      if (!userId) return [];
      const { data, error } = await supabase
        .from("doctor_applications")
        .select(DOCTOR_APPLICATION_SELECT)
        .eq("applicant_id", userId)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data.map(mapDoctorApplication);
    },
  });
}

export function useSubmitDoctorApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ input, ownerId }: { input: DoctorApplicationInput; ownerId: string }) => {
      const authorization = await providerSubmissionAuthorization(ownerId);
      const { error } = await supabase
        .from("doctor_applications")
        .insert(input)
        .setHeader("Authorization", authorization)
        .select("id")
        .single();
      if (error) throw error;
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["doctor_applications"] }),
  });
}

export function useDoctorApplicationsForReview(enabled: boolean, page: number, showAll = false) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["doctor_applications", showAll ? "all" : "submitted", user?.id, page],
    enabled: enabled && !!user,
    retry: false,
    queryFn: async () => {
      const query = supabase
        .from("doctor_applications")
        .select(DOCTOR_APPLICATION_SELECT, { count: "exact" });
      if (!showAll) query.eq("status", "submitted");
      const start = page * APPLICATION_REVIEW_PAGE_SIZE;
      const { data, error, count } = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(start, start + APPLICATION_REVIEW_PAGE_SIZE - 1);
      if (page > 0 && error?.code === "PGRST103") return { rows: [], count: null, exhausted: true };
      if (error) throw error;
      return { rows: data.map(mapDoctorApplication), count, exhausted: false };
    },
  });
}

export function useReviewDoctorApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (args: { applicationId: string; approve: boolean; note: string }) => {
      const { data, error } = await supabase.rpc("admin_review_doctor_application", {
        p_application_id: args.applicationId,
        p_approve: args.approve,
        p_note: args.note.trim() || null,
      });
      if (error) throw error;
      return data;
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["doctor_applications"] });
      queryClient.invalidateQueries({ queryKey: ["clinic_doctors"] });
    },
  });
}

export const DOCTOR_STATUS_KEY: Record<DoctorApplicationStatus, MessageKey> = {
  submitted: "apply.status.submitted",
  approved: "apply.status.approved",
  rejected: "apply.status.rejected",
  withdrawn: "apply.status.withdrawn",
};
