
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const runtime = "nodejs";

const PROTECTED_ADMINS = [
  "31e58697-dc47-4fa9-bc93-5c1221641b9b",
  "36008377-145c-4e7a-9028-646eeab905f1",
];

export async function POST(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceKey) {
    return NextResponse.json(
      { error: "Configurazione server incompleta." },
      { status: 500 }
    );
  }

  const authorization = request.headers.get("authorization");
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];

  if (!token) {
    return NextResponse.json(
      { error: "Autenticazione richiesta." },
      { status: 401 }
    );
  }

  const supabase = createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  try {
    const {
      data: { user: caller },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !caller) {
      return NextResponse.json(
        { error: "Sessione non valida." },
        { status: 401 }
      );
    }

    const body = await request.json().catch(() => ({}));

    const targetId =
      typeof body.userId === "string" && body.userId.trim()
        ? body.userId.trim()
        : caller.id;

    const { data: callerAdmin, error: callerAdminError } =
      await supabase
        .from("platform_admins")
        .select("user_id")
        .eq("user_id", caller.id)
        .maybeSingle();

    if (callerAdminError) throw callerAdminError;

    const isPlatformAdmin = !!callerAdmin;
    const isSelfDeletion = targetId === caller.id;

    if (!isSelfDeletion && !isPlatformAdmin) {
      return NextResponse.json(
        { error: "Non puoi eliminare l'account di un altro utente." },
        { status: 403 }
      );
    }

    if (PROTECTED_ADMINS.includes(targetId)) {
      return NextResponse.json(
        { error: "Questo account amministratore è protetto." },
        { status: 403 }
      );
    }

    const { data: targetAdmin, error: targetAdminError } =
      await supabase
        .from("platform_admins")
        .select("user_id")
        .eq("user_id", targetId)
        .maybeSingle();

    if (targetAdminError) throw targetAdminError;

    if (targetAdmin) {
      return NextResponse.json(
        { error: "Non è consentita la cancellazione di un amministratore." },
        { status: 403 }
      );
    }

    const {
      data: { user: target },
      error: targetError,
    } = await supabase.auth.admin.getUserById(targetId);

    if (targetError || !target || !target.email) {
      return NextResponse.json(
        { error: "Account da eliminare non trovato." },
        { status: 404 }
      );
    }

    const { data: owners, error: ownersError } = await supabase
      .from("resort_owners")
      .select("resort_id")
      .eq("user_id", targetId)
      .limit(1);

    if (ownersError) throw ownersError;

    if (owners?.length) {
      return NextResponse.json(
        {
          error:
            "Prima devi trasferire la proprietà del resort a un altro responsabile.",
        },
        { status: 409 }
      );
    }

    // Verifica i riferimenti storici che impediscono
    // la cancellazione tramite vincoli del database.

    const checks = [
      {
        table: "court_bookings",
        column: "created_by",
      },
      {
        table: "court_maintenance",
        column: "created_by",
      },
      {
        table: "court_maintenance_history",
        column: "performed_by",
      },
      {
        table: "lesson_instructors",
        column: "created_by",
      },
      {
        table: "sports_lessons",
        column: "instructor_user_id",
      },
      {
        table: "sports_lessons",
        column: "created_by",
      },
      {
        table: "resort_customer_permissions",
        column: "granted_by",
      },
    ] as const;

    for (const check of checks) {
      const { count, error } = await supabase
        .from(check.table)
        .select("*", { count: "exact", head: true })
        .eq(check.column, targetId);

      if (error) throw error;

      if ((count ?? 0) > 0) {
        return NextResponse.json(
          {
            error:
              "Esistono attività storiche collegate all'account. È necessaria una verifica prima della cancellazione.",
            reference: check.table,
          },
          { status: 409 }
        );
      }
    }

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("full_name")
      .eq("id", targetId)
      .maybeSingle();

    if (profileError) throw profileError;

    const displayName =
      profile?.full_name ||
      target.user_metadata?.full_name ||
      "Utente eliminato";

    const { data: memberships, error: membershipsError } =
      await supabase
        .from("resort_memberships")
        .select("resort_id, role, is_active, created_at")
        .eq("user_id", targetId);

    if (membershipsError) throw membershipsError;

    const { data: previousHistory, error: previousHistoryError } =
      await supabase
        .from("historical_staff_identities")
        .select("resort_id, original_user_id, display_name, historical_role, membership_was_active, membership_created_at, deleted_at")
        .eq("original_user_id", targetId);

    if (previousHistoryError) throw previousHistoryError;

    if ((previousHistory || []).some((row) => row.deleted_at !== null)) {
      return NextResponse.json(
        {
          error:
            "Esiste già uno storico di cancellazione per questo account. Serve una verifica manuale.",
        },
        { status: 409 }
      );
    }

    const { data: hmac, error: hmacError } = await supabase.rpc(
      "get_deleted_email_hmac",
      { p_email: target.email }
    );

    if (
      hmacError ||
      typeof hmac !== "string" ||
      !/^[0-9a-f]{64}$/.test(hmac)
    ) {
      throw new Error("Verifica sicura dell'email non riuscita.");
    }

    const { data: existingEmail, error: registryCheckError } =
      await supabase
        .from("deleted_email_registry")
        .select("email_hmac")
        .eq("email_hmac", hmac)
        .maybeSingle();

    if (registryCheckError) throw registryCheckError;

    if (existingEmail) {
      return NextResponse.json(
        {
          error:
            "Questa email è già presente nel registro delle cancellazioni.",
        },
        { status: 409 }
      );
    }

    const historicalRows = (memberships || []).map((membership) => ({
      resort_id: membership.resort_id,
      original_user_id: targetId,
      display_name: displayName,
      historical_role: String(membership.role),
      membership_was_active: membership.is_active,
      membership_created_at: membership.created_at,
      deleted_at: new Date().toISOString(),
    }));

    let registrySaved = false;

    try {
      if (historicalRows.length > 0) {
        const { error: historyError } = await supabase
          .from("historical_staff_identities")
          .upsert(historicalRows, {
            onConflict: "original_user_id,resort_id",
          });

        if (historyError) throw historyError;
      }

      const { error: registryError } = await supabase
        .from("deleted_email_registry")
        .insert({
          email_hmac: hmac,
          key_version: 1,
          reason: isSelfDeletion
            ? "self_deletion"
            : "admin_deletion",
        });

      if (registryError) throw registryError;

      registrySaved = true;

      const { error: deleteError } =
        await supabase.auth.admin.deleteUser(targetId);

      if (deleteError) {
        // Verifica se l'account esiste ancora.
        const {
          data: { user: accountAfterError },
          error: verifyError,
        } = await supabase.auth.admin.getUserById(targetId);

        if (!verifyError && accountAfterError) {
          // L'account esiste ancora: ripristina lo stato precedente.
          if (registrySaved) {
            const { error: rollbackError } = await supabase
              .from("deleted_email_registry")
              .delete()
              .eq("email_hmac", hmac);

            if (rollbackError) {
              throw new Error(
                "Cancellazione non riuscita. Registro da verificare manualmente."
              );
            }
          }

          if (previousHistory?.length) {
            const { error: restoreError } = await supabase
              .from("historical_staff_identities")
              .upsert(previousHistory, {
                onConflict: "original_user_id,resort_id",
              });

            if (restoreError) {
              throw new Error(
                "Cancellazione non riuscita. Storico da verificare manualmente."
              );
            }
          } else {
            const { error: cleanupError } = await supabase
              .from("historical_staff_identities")
              .delete()
              .eq("original_user_id", targetId);

            if (cleanupError) {
              throw new Error(
                "Cancellazione non riuscita. Storico da verificare manualmente."
              );
            }
          }
        } else {
          // Stato incerto: non rimuovere le protezioni.
          throw new Error(
            "Esito della cancellazione da verificare. Registro e storico sono stati mantenuti per sicurezza."
          );
        }

        throw deleteError;
      }

      return NextResponse.json({
        success: true,
        message:
          "Account eliminato. Lo storico dei resort è stato conservato.",
      });
    } catch (operationError) {
      throw operationError;
    }
  } catch (error) {
    console.error("Errore cancellazione account:", error);

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Errore durante la cancellazione dell'account.",
      },
      { status: 500 }
    );
  }
}
