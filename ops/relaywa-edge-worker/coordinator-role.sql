-- DBA-reviewed grant script, NOT an application migration.
-- Run only against the intended database after migrations 057-064.
-- No login password or secret in this file. No application-table ownership.
BEGIN;
CREATE ROLE relaywa_failover_coordinator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO relaywa_failover_coordinator;
GRANT SELECT (id,organization_id,worker_id,ownership_instance_id,ownership_epoch,engine,status,deleted_at,worker_lease_expires_at,last_heartbeat_at), UPDATE (worker_id,ownership_instance_id,ownership_epoch,worker_lease_expires_at,status,updated_at)
 ON public.whatsapp_sessions TO relaywa_failover_coordinator;
GRANT SELECT (session_id,direction,status) ON public.whatsapp_messages TO relaywa_failover_coordinator;
GRANT SELECT (session_id,status) ON public.whatsapp_session_commands TO relaywa_failover_coordinator;
GRANT SELECT (id,worker_id,revoked_at), INSERT (id,worker_id,token_sha256,revoked_at), UPDATE (revoked_at)
 ON public.relaywa_runtime_instances TO relaywa_failover_coordinator;
GRANT SELECT,INSERT ON public.relaywa_primary_enrollments,public.relaywa_failover_incidents,public.relaywa_runtime_admission TO relaywa_failover_coordinator;
GRANT UPDATE (phase,recovery_authorized_at) ON public.relaywa_primary_enrollments TO relaywa_failover_coordinator;
GRANT UPDATE (phase,updated_at,completed_at,cooldown_until,manual_failback,manual_recovery_required) ON public.relaywa_failover_incidents TO relaywa_failover_coordinator;
GRANT UPDATE (instance_id,accepting,updated_at) ON public.relaywa_runtime_admission TO relaywa_failover_coordinator;
GRANT SELECT,INSERT ON public.relaywa_inactive_session_dispositions,public.relaywa_failover_auth_moves,public.relaywa_failover_phase_events,public.relaywa_failover_backup_records TO relaywa_failover_coordinator;
-- Explicitly leave role NOLOGIN. DBA must inspect effective privileges
-- (including PUBLIC grants), then provision a unique password securely.
COMMIT;
