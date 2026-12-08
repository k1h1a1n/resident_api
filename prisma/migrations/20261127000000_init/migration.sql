-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Occupancy" AS ENUM ('OWNER_OCCUPIED', 'RENTED', 'VACANT');

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('SUPER_ADMIN', 'COMMITTEE', 'RESIDENT', 'GUARD', 'STAFF');

-- CreateEnum
CREATE TYPE "ResidentType" AS ENUM ('OWNER', 'TENANT', 'FAMILY');

-- CreateEnum
CREATE TYPE "CommitteeDesignation" AS ENUM ('CHAIRMAN', 'SECRETARY', 'TREASURER', 'MEMBER');

-- CreateEnum
CREATE TYPE "MemberRelation" AS ENUM ('OWNER', 'TENANT', 'SPOUSE', 'CHILD', 'PARENT', 'OTHER');

-- CreateEnum
CREATE TYPE "VehicleType" AS ENUM ('CAR', 'BIKE');

-- CreateEnum
CREATE TYPE "RegistrationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "NoticeCategory" AS ENUM ('GENERAL', 'URGENT', 'MAINTENANCE', 'MEETING', 'EVENT', 'RULES');

-- CreateEnum
CREATE TYPE "NoticeAudience" AS ENUM ('ALL', 'WING', 'OWNERS', 'TENANTS');

-- CreateEnum
CREATE TYPE "VisitorPurpose" AS ENUM ('GUEST', 'DELIVERY', 'CAB', 'SERVICE', 'DAILY_HELP');

-- CreateEnum
CREATE TYPE "VisitorStatus" AS ENUM ('PENDING', 'APPROVED', 'DENIED', 'LEFT_AT_GATE', 'NO_RESPONSE', 'CHECKED_IN', 'CHECKED_OUT');

-- CreateEnum
CREATE TYPE "DailyHelpType" AS ENUM ('MAID', 'COOK', 'DRIVER', 'NANNY', 'CLEANER');

-- CreateEnum
CREATE TYPE "SosStatus" AS ENUM ('ACTIVE', 'ACKNOWLEDGED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('UPI', 'CARD', 'NET_BANKING', 'CASH', 'CHEQUE');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('CREATED', 'CAPTURED', 'FAILED', 'REVERSED');

-- CreateEnum
CREATE TYPE "PollType" AS ENUM ('SINGLE_CHOICE', 'MULTIPLE_CHOICE', 'YES_NO', 'RATING');

-- CreateEnum
CREATE TYPE "PollEligibility" AS ENUM ('ALL_RESIDENTS', 'OWNERS_ONLY');

-- CreateEnum
CREATE TYPE "VoteScope" AS ENUM ('PER_FLAT', 'PER_MEMBER');

-- CreateEnum
CREATE TYPE "ResultVisibility" AS ENUM ('ALWAYS', 'AFTER_VOTING', 'AFTER_CLOSE');

-- CreateEnum
CREATE TYPE "ComplaintStatus" AS ENUM ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');

-- CreateEnum
CREATE TYPE "ComplaintScope" AS ENUM ('PERSONAL', 'COMMON_AREA');

-- CreateEnum
CREATE TYPE "ComplaintCategory" AS ENUM ('PLUMBING', 'ELECTRICAL', 'LIFT', 'SECURITY', 'CLEANING', 'PARKING', 'OTHER');

-- CreateEnum
CREATE TYPE "ServiceCategory" AS ENUM ('GROCERY', 'ELECTRICIAN', 'PLUMBER', 'CARPENTER', 'MEDICAL', 'LAUNDRY', 'PEST_CONTROL', 'TIFFIN');

-- CreateEnum
CREATE TYPE "EmergencyKind" AS ENUM ('NATIONAL', 'POLICE', 'FIRE', 'AMBULANCE', 'WOMEN', 'HOSPITAL');

-- CreateEnum
CREATE TYPE "ConversationType" AS ENUM ('DIRECT', 'GROUP');

-- CreateEnum
CREATE TYPE "GroupKind" AS ENUM ('WING', 'COMMITTEE', 'SOCIETY');

-- CreateEnum
CREATE TYPE "MessageKind" AS ENUM ('TEXT', 'IMAGE', 'DOCUMENT');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('INSERT', 'UPDATE', 'DELETE');

-- CreateTable
CREATE TABLE "societies" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "approval_timeout_sec" INTEGER NOT NULL DEFAULT 60,
    "bill_due_day" INTEGER NOT NULL DEFAULT 10,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "societies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wings" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "floors" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "wings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "flats" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "wing_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "floor" INTEGER NOT NULL,
    "area_sqft" INTEGER NOT NULL,
    "occupancy" "Occupancy" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "flats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "roles" "Role"[],
    "resident_type" "ResidentType",
    "flat_id" UUID,
    "designation" "CommitteeDesignation",
    "post" TEXT,
    "show_phone_in_directory" BOOLEAN NOT NULL DEFAULT true,
    "last_seen_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "flat_members" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "flat_id" UUID NOT NULL,
    "user_id" UUID,
    "name" TEXT NOT NULL,
    "relation" "MemberRelation" NOT NULL,
    "phone" TEXT,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "flat_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicles" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "flat_id" UUID NOT NULL,
    "type" "VehicleType" NOT NULL,
    "number" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "parking_slot" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "vehicles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "parking_slots" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "flat_id" UUID,
    "code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "parking_slots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registrations" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "flat_label" TEXT NOT NULL,
    "resident_type" "ResidentType" NOT NULL,
    "document_name" TEXT NOT NULL,
    "status" "RegistrationStatus" NOT NULL DEFAULT 'PENDING',
    "rejection_reason" TEXT,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "submitted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "registrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "counters" (
    "society_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" INTEGER NOT NULL,

    CONSTRAINT "counters_pkey" PRIMARY KEY ("society_id","key")
);

-- CreateTable
CREATE TABLE "otp_requests" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "phone" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "consumed_at" TIMESTAMPTZ(3),
    "ip" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "otp_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "family_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "replaced_by" UUID,
    "user_agent" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_tokens" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "device_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notices" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "category" "NoticeCategory" NOT NULL,
    "audience" "NoticeAudience" NOT NULL,
    "wing_names" TEXT[],
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "requires_ack" BOOLEAN NOT NULL DEFAULT false,
    "published_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3),
    "notified_at" TIMESTAMPTZ(3),
    "target_count" INTEGER NOT NULL,
    "posted_by" TEXT NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "notices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notice_attachments" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "notice_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "preview_url" TEXT NOT NULL,
    "size_kb" INTEGER NOT NULL,
    "pages" INTEGER,

    CONSTRAINT "notice_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notice_reads" (
    "notice_id" UUID NOT NULL,
    "flat_id" UUID NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acknowledged_at" TIMESTAMPTZ(3),
    "acknowledged_by" UUID,

    CONSTRAINT "notice_reads_pkey" PRIMARY KEY ("notice_id","flat_id")
);

-- CreateTable
CREATE TABLE "visitors" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "flat_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "photo_url" TEXT,
    "purpose" "VisitorPurpose" NOT NULL,
    "company" TEXT,
    "vehicle_number" TEXT,
    "status" "VisitorStatus" NOT NULL,
    "approval_expires_at" TIMESTAMPTZ(3),
    "responded_at" TIMESTAMPTZ(3),
    "responded_by" TEXT,
    "responded_by_id" UUID,
    "check_in_at" TIMESTAMPTZ(3),
    "check_out_at" TIMESTAMPTZ(3),
    "pre_approval_id" UUID,
    "logged_by" TEXT,
    "logged_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "visitors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pre_approvals" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "flat_id" UUID NOT NULL,
    "guest_name" TEXT NOT NULL,
    "guest_phone" TEXT,
    "valid_on" DATE NOT NULL,
    "code" TEXT NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "pre_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "daily_help" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "type" "DailyHelpType" NOT NULL,
    "phone" TEXT NOT NULL,
    "is_inside" BOOLEAN NOT NULL DEFAULT false,
    "last_in_at" TIMESTAMPTZ(3),
    "last_out_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "daily_help_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "daily_help_flats" (
    "daily_help_id" UUID NOT NULL,
    "flat_id" UUID NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "daily_help_flats_pkey" PRIMARY KEY ("daily_help_id","flat_id")
);

-- CreateTable
CREATE TABLE "daily_help_logs" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "daily_help_id" UUID NOT NULL,
    "direction" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "logged_by" UUID,

    CONSTRAINT "daily_help_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sos_alerts" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "raised_by_id" UUID NOT NULL,
    "raised_by" TEXT NOT NULL,
    "flat_id" UUID NOT NULL,
    "flat_label" TEXT NOT NULL,
    "status" "SosStatus" NOT NULL DEFAULT 'ACTIVE',
    "notified_guards" INTEGER NOT NULL,
    "notified_committee" INTEGER NOT NULL,
    "acknowledged_by" TEXT,
    "acknowledged_by_id" UUID,
    "acknowledged_at" TIMESTAMPTZ(3),
    "raised_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sos_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_rules" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "rate_per_sqft_paise" INTEGER NOT NULL,
    "fixed_charges" JSONB NOT NULL,
    "due_day" INTEGER NOT NULL,
    "late_fee_paise" INTEGER NOT NULL,
    "grace_days" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bills" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "flat_id" UUID NOT NULL,
    "period" TEXT NOT NULL,
    "period_label" TEXT NOT NULL,
    "due_date" DATE NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "bills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bill_items" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "bill_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "bill_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "bill_id" UUID NOT NULL,
    "flat_id" UUID NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "late_fee_paise" INTEGER NOT NULL DEFAULT 0,
    "method" "PaymentMethod" NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'CREATED',
    "reference" TEXT,
    "receipt_no" TEXT,
    "gateway" TEXT NOT NULL,
    "gateway_order_id" TEXT,
    "gateway_payment_id" TEXT,
    "paid_at" TIMESTAMPTZ(3),
    "paid_by_id" UUID,
    "paid_by_name" TEXT,
    "recorded_by" UUID,
    "reversed_at" TIMESTAMPTZ(3),
    "reversal_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "expenses" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "vendor" TEXT NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "spent_on" DATE NOT NULL,
    "bill_photo_url" TEXT,
    "notes" TEXT,
    "created_by" UUID,
    "voided_at" TIMESTAMPTZ(3),
    "void_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "expenses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "polls" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "type" "PollType" NOT NULL,
    "eligibility" "PollEligibility" NOT NULL,
    "vote_scope" "VoteScope" NOT NULL,
    "anonymous" BOOLEAN NOT NULL DEFAULT true,
    "result_visibility" "ResultVisibility" NOT NULL,
    "allow_vote_change" BOOLEAN NOT NULL DEFAULT false,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "quorum_percent" INTEGER,
    "created_by" TEXT NOT NULL,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "polls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "poll_options" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "poll_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "poll_options_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "poll_ballots" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "poll_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "flat_id" UUID,
    "flat_lock" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "poll_ballots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "poll_ballot_choices" (
    "ballot_id" UUID NOT NULL,
    "option_id" UUID NOT NULL,

    CONSTRAINT "poll_ballot_choices_pkey" PRIMARY KEY ("ballot_id","option_id")
);

-- CreateTable
CREATE TABLE "staff" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "staff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaints" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "ticket_no" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" "ComplaintCategory" NOT NULL,
    "scope" "ComplaintScope" NOT NULL,
    "flat_id" UUID NOT NULL,
    "raised_by_id" UUID NOT NULL,
    "raised_by_name" TEXT NOT NULL,
    "photo_urls" TEXT[],
    "status" "ComplaintStatus" NOT NULL DEFAULT 'OPEN',
    "assigned_to_id" UUID,
    "rating" INTEGER,
    "feedback" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "complaints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaint_updates" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "complaint_id" UUID NOT NULL,
    "status" "ComplaintStatus" NOT NULL,
    "note" TEXT,
    "by" TEXT NOT NULL,
    "by_id" UUID,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "complaint_updates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "services_directory" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "category" "ServiceCategory" NOT NULL,
    "phone" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "distance_km" DOUBLE PRECISION NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "services_directory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_ratings" (
    "service_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "rating" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "service_ratings_pkey" PRIMARY KEY ("service_id","user_id")
);

-- CreateTable
CREATE TABLE "emergency_contacts" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "kind" "EmergencyKind" NOT NULL,
    "note" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "emergency_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "society_contacts" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "society_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "type" "ConversationType" NOT NULL,
    "title" TEXT,
    "subtitle" TEXT,
    "group_kind" "GroupKind",
    "direct_key" TEXT,
    "last_message_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversation_members" (
    "conversation_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "last_read_at" TIMESTAMPTZ(3),
    "last_delivered_at" TIMESTAMPTZ(3),
    "joined_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_members_pkey" PRIMARY KEY ("conversation_id","user_id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "conversation_id" UUID NOT NULL,
    "sender_id" UUID NOT NULL,
    "client_id" TEXT NOT NULL,
    "kind" "MessageKind" NOT NULL,
    "text" TEXT,
    "attachment" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_blocks" (
    "blocker_id" UUID NOT NULL,
    "blocked_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_blocks_pkey" PRIMARY KEY ("blocker_id","blocked_id")
);

-- CreateTable
CREATE TABLE "user_reports" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID NOT NULL,
    "reporter_id" UUID NOT NULL,
    "reported_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "files" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size_kb" INTEGER NOT NULL,
    "uploaded_by" UUID,
    "uploaded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "society_id" UUID,
    "actor_id" UUID,
    "action" "AuditAction" NOT NULL,
    "table_name" TEXT NOT NULL,
    "record_id" TEXT,
    "old_values" JSONB,
    "new_values" JSONB,
    "changed_fields" TEXT[],
    "request_id" TEXT,
    "ip_address" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "wings_society_id_name_key" ON "wings"("society_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "flats_society_id_label_key" ON "flats"("society_id", "label");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE INDEX "users_society_id_idx" ON "users"("society_id");

-- CreateIndex
CREATE INDEX "users_flat_id_idx" ON "users"("flat_id");

-- CreateIndex
CREATE INDEX "flat_members_flat_id_idx" ON "flat_members"("flat_id");

-- CreateIndex
CREATE UNIQUE INDEX "parking_slots_society_id_code_key" ON "parking_slots"("society_id", "code");

-- CreateIndex
CREATE INDEX "registrations_society_id_status_idx" ON "registrations"("society_id", "status");

-- CreateIndex
CREATE INDEX "otp_requests_phone_created_at_idx" ON "otp_requests"("phone", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "refresh_tokens_family_id_idx" ON "refresh_tokens"("family_id");

-- CreateIndex
CREATE UNIQUE INDEX "device_tokens_token_key" ON "device_tokens"("token");

-- CreateIndex
CREATE INDEX "device_tokens_user_id_idx" ON "device_tokens"("user_id");

-- CreateIndex
CREATE INDEX "notices_society_id_published_at_idx" ON "notices"("society_id", "published_at");

-- CreateIndex
CREATE INDEX "visitors_society_id_created_at_idx" ON "visitors"("society_id", "created_at");

-- CreateIndex
CREATE INDEX "visitors_flat_id_created_at_idx" ON "visitors"("flat_id", "created_at");

-- CreateIndex
CREATE INDEX "visitors_status_approval_expires_at_idx" ON "visitors"("status", "approval_expires_at");

-- CreateIndex
CREATE INDEX "pre_approvals_society_id_code_valid_on_idx" ON "pre_approvals"("society_id", "code", "valid_on");

-- CreateIndex
CREATE INDEX "sos_alerts_society_id_status_idx" ON "sos_alerts"("society_id", "status");

-- CreateIndex
CREATE INDEX "bills_society_id_period_idx" ON "bills"("society_id", "period");

-- CreateIndex
CREATE UNIQUE INDEX "bills_flat_id_period_key" ON "bills"("flat_id", "period");

-- CreateIndex
CREATE UNIQUE INDEX "payments_receipt_no_key" ON "payments"("receipt_no");

-- CreateIndex
CREATE UNIQUE INDEX "payments_gateway_order_id_key" ON "payments"("gateway_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_gateway_payment_id_key" ON "payments"("gateway_payment_id");

-- CreateIndex
CREATE INDEX "payments_society_id_paid_at_idx" ON "payments"("society_id", "paid_at");

-- CreateIndex
CREATE INDEX "payments_flat_id_idx" ON "payments"("flat_id");

-- CreateIndex
CREATE INDEX "expenses_society_id_spent_on_idx" ON "expenses"("society_id", "spent_on");

-- CreateIndex
CREATE INDEX "polls_society_id_ends_at_idx" ON "polls"("society_id", "ends_at");

-- CreateIndex
CREATE UNIQUE INDEX "poll_ballots_poll_id_user_id_key" ON "poll_ballots"("poll_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "poll_ballots_poll_id_flat_lock_key" ON "poll_ballots"("poll_id", "flat_lock");

-- CreateIndex
CREATE INDEX "complaints_society_id_created_at_idx" ON "complaints"("society_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "complaints_society_id_ticket_no_key" ON "complaints"("society_id", "ticket_no");

-- CreateIndex
CREATE INDEX "complaint_updates_complaint_id_at_idx" ON "complaint_updates"("complaint_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_direct_key_key" ON "conversations"("direct_key");

-- CreateIndex
CREATE INDEX "conversations_society_id_idx" ON "conversations"("society_id");

-- CreateIndex
CREATE INDEX "conversation_members_user_id_idx" ON "conversation_members"("user_id");

-- CreateIndex
CREATE INDEX "messages_conversation_id_created_at_idx" ON "messages"("conversation_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "messages_sender_id_client_id_key" ON "messages"("sender_id", "client_id");

-- CreateIndex
CREATE UNIQUE INDEX "files_key_key" ON "files"("key");

-- CreateIndex
CREATE INDEX "audit_logs_society_id_table_name_record_id_idx" ON "audit_logs"("society_id", "table_name", "record_id");

-- CreateIndex
CREATE INDEX "audit_logs_society_id_created_at_idx" ON "audit_logs"("society_id", "created_at");

-- AddForeignKey
ALTER TABLE "wings" ADD CONSTRAINT "wings_society_id_fkey" FOREIGN KEY ("society_id") REFERENCES "societies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "flats" ADD CONSTRAINT "flats_society_id_fkey" FOREIGN KEY ("society_id") REFERENCES "societies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "flats" ADD CONSTRAINT "flats_wing_id_fkey" FOREIGN KEY ("wing_id") REFERENCES "wings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_society_id_fkey" FOREIGN KEY ("society_id") REFERENCES "societies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "flat_members" ADD CONSTRAINT "flat_members_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "parking_slots" ADD CONSTRAINT "parking_slots_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notice_attachments" ADD CONSTRAINT "notice_attachments_notice_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "notices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notice_reads" ADD CONSTRAINT "notice_reads_notice_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "notices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "visitors" ADD CONSTRAINT "visitors_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pre_approvals" ADD CONSTRAINT "pre_approvals_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_help_flats" ADD CONSTRAINT "daily_help_flats_daily_help_id_fkey" FOREIGN KEY ("daily_help_id") REFERENCES "daily_help"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_help_flats" ADD CONSTRAINT "daily_help_flats_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_help_logs" ADD CONSTRAINT "daily_help_logs_daily_help_id_fkey" FOREIGN KEY ("daily_help_id") REFERENCES "daily_help"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bills" ADD CONSTRAINT "bills_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bill_items" ADD CONSTRAINT "bill_items_bill_id_fkey" FOREIGN KEY ("bill_id") REFERENCES "bills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_bill_id_fkey" FOREIGN KEY ("bill_id") REFERENCES "bills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "poll_options" ADD CONSTRAINT "poll_options_poll_id_fkey" FOREIGN KEY ("poll_id") REFERENCES "polls"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "poll_ballots" ADD CONSTRAINT "poll_ballots_poll_id_fkey" FOREIGN KEY ("poll_id") REFERENCES "polls"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "poll_ballot_choices" ADD CONSTRAINT "poll_ballot_choices_ballot_id_fkey" FOREIGN KEY ("ballot_id") REFERENCES "poll_ballots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "poll_ballot_choices" ADD CONSTRAINT "poll_ballot_choices_option_id_fkey" FOREIGN KEY ("option_id") REFERENCES "poll_options"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "flats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_assigned_to_id_fkey" FOREIGN KEY ("assigned_to_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_updates" ADD CONSTRAINT "complaint_updates_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_ratings" ADD CONSTRAINT "service_ratings_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services_directory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═══════════════════════════════════════════════════════════════════════════
-- Hand-written: audit trail and financial-record protection
-- ═══════════════════════════════════════════════════════════════════════════

-- Records every change to audited tables. The acting user, request id and IP come from
-- transaction-local settings that PrismaService.tx() sets (set_config(..., true)).
CREATE OR REPLACE FUNCTION audit_row_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  old_row  jsonb := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  new_row  jsonb := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  row_data jsonb := coalesce(new_row, old_row);
  changed  text[] := '{}';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT coalesce(array_agg(n.key ORDER BY n.key), '{}') INTO changed
    FROM jsonb_each(new_row) AS n
    WHERE n.value IS DISTINCT FROM old_row -> n.key
      AND n.key NOT IN ('updated_at', 'last_seen_at');
    IF coalesce(array_length(changed, 1), 0) = 0 THEN
      RETURN NEW; -- only bookkeeping columns changed
    END IF;
  END IF;

  INSERT INTO audit_logs (society_id, actor_id, action, table_name, record_id, old_values, new_values, changed_fields, request_id, ip_address)
  VALUES (
    nullif(row_data ->> 'society_id', '')::uuid,
    nullif(current_setting('app.actor_id', true), '')::uuid,
    TG_OP::"AuditAction",
    TG_TABLE_NAME,
    coalesce(row_data ->> 'id', row_data ->> 'ballot_id'),
    old_row,
    new_row,
    changed,
    nullif(current_setting('app.request_id', true), ''),
    nullif(current_setting('app.ip', true), '')
  );
  RETURN coalesce(NEW, OLD);
END $$;

CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: this table is append-only (use a reversal or status change)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'P0001';
END $$;

-- The audit log itself can never be edited or deleted.
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Financial records and votes are never deleted.
CREATE TRIGGER billing_rules_no_delete BEFORE DELETE ON billing_rules FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER bills_no_delete         BEFORE DELETE ON bills         FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER bill_items_no_delete    BEFORE DELETE ON bill_items    FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER payments_no_delete      BEFORE DELETE ON payments      FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER expenses_no_delete      BEFORE DELETE ON expenses      FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER poll_ballots_no_delete  BEFORE DELETE ON poll_ballots  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Audited tables.
CREATE TRIGGER audit_billing_rules       AFTER INSERT OR UPDATE OR DELETE ON billing_rules       FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_bills               AFTER INSERT OR UPDATE OR DELETE ON bills               FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_bill_items          AFTER INSERT OR UPDATE OR DELETE ON bill_items          FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_payments            AFTER INSERT OR UPDATE OR DELETE ON payments            FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_expenses            AFTER INSERT OR UPDATE OR DELETE ON expenses            FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_polls               AFTER INSERT OR UPDATE OR DELETE ON polls               FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_poll_ballots        AFTER INSERT OR UPDATE OR DELETE ON poll_ballots        FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_poll_ballot_choices AFTER INSERT OR UPDATE OR DELETE ON poll_ballot_choices FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_users               AFTER INSERT OR UPDATE OR DELETE ON users               FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_flat_members        AFTER INSERT OR UPDATE OR DELETE ON flat_members        FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_registrations       AFTER INSERT OR UPDATE OR DELETE ON registrations       FOR EACH ROW EXECUTE FUNCTION audit_row_change();

-- At most one captured payment per bill.
CREATE UNIQUE INDEX payments_one_captured_per_bill ON payments (bill_id) WHERE status = 'CAPTURED';
