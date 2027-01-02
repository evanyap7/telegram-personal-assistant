import { telegramUpdateSchema } from "@/lib/telegram-types";
import { safeCompare } from "@/lib/security";
import {
  hasProcessedUpdate,
  markUpdateCompleted,
  markUpdateFailed,
} from "@/lib/finance";
import { timeStage } from "@/lib/timing";
import {
  sendTelegramChatAction,
  sendTelegramMessage,
} from "@/lib/telegram";
import {
  cleanupCompletedMediaGroups,
  mediaGroupBatches,
  processAssistantImages,
  recentlyCompletedMediaGroups,
} from "@/lib/handlers/media-handler";
import { dispatchCallback } from "@/lib/telegram/callback-router";
import {
  createDefaultReconcileDeps,
  handleStatementPdf,
  isPdfDocument,
} from "@/lib/statement-reconcile";
import { logChatMessage } from "@/lib/chat-history";
import { handleVoiceNoteAction } from "@/lib/voice-transcribe";
import type { InputMode } from "@/lib/agent/input-mode";
import { handleEgoText } from "@/lib/telegram/ego-pipeline";
import { reportError } from "@/lib/report-error";
import {
  createDefaultDraftDeps,
  handleDraftNote,
  handlePortfolioDraftCallback,
  parseNotePromptId,
} from "@/lib/handlers/portfolio-draft";

// Worst case is the orchestrator's 10 model steps plus a delegate agent's 8: about 60-90 s.
// 120 s leaves headroom and stops a runaway agent loop well before the platform default.
export const maxDuration = 120;

const inFlightTelegramUpdateIds = new Set<number>();

function log(event: string, values: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, timestamp: new Date().toISOString(), ...values }));
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export async function POST(request: Request) {
  const startedAt = Date.now();

  const secretHeader = request.headers.get("x-telegram-bot-api-secret-token");
  if (!safeCompare(secretHeader, process.env.TELEGRAM_WEBHOOK_SECRET)) {
    log("telegram.webhook.unauthorized");
    return new Response("Unauthorized", { status: 401 });
  }

  let updateId: number | null = null;
  let currentChatId: number | null = null;

  try {
    const update = telegramUpdateSchema.parse(await request.json());
    const currentUpdateId = update.update_id;
    updateId = currentUpdateId;

    const allowedUserId = Number(process.env.TELEGRAM_ALLOWED_USER_ID);
    if (!allowedUserId) {
      throw new Error("TELEGRAM_ALLOWED_USER_ID is missing.");
    }

    const senderId = update.message?.from.id ?? update.callback_query?.from.id;
    if (!senderId) {
      log("telegram.webhook.forbidden", { updateId: currentUpdateId });
      return new Response("Forbidden", { status: 403 });
    }

    // EGO is single-user. Anyone else is ignored before any Sheets call; 200 stops Telegram retries.
    if (senderId !== allowedUserId) {
      log("telegram.webhook.non_owner_ignored", { updateId: currentUpdateId, senderId });
      return Response.json({ ok: true });
    }

    if (inFlightTelegramUpdateIds.has(currentUpdateId)) {
      log("telegram.webhook.duplicate_skipped", {
        updateId: currentUpdateId,
        inFlight: true,
        durationMs: Date.now() - startedAt,
      });
      return Response.json({ ok: true });
    }

    const isDuplicate = await timeStage(
      "dedupe",
      () => hasProcessedUpdate(currentUpdateId),
      { updateId: currentUpdateId }
    );
    if (isDuplicate) {
      log("telegram.webhook.duplicate_skipped", {
        updateId: currentUpdateId,
        durationMs: Date.now() - startedAt,
      });
      return Response.json({ ok: true });
    }

    inFlightTelegramUpdateIds.add(currentUpdateId);

    // Portfolio draft buttons (Approve / Reject / Edit). Owner-only inside the handler too.
    const draftCallback = update.callback_query;
    if (draftCallback?.data?.startsWith("pd:")) {
      await handlePortfolioDraftCallback(
        {
          data: draftCallback.data,
          userId: draftCallback.from.id,
          callbackId: draftCallback.id,
          chatId: draftCallback.message.chat.id,
          messageId: draftCallback.message.message_id,
        },
        createDefaultDraftDeps()
      );
      await markUpdateCompleted(updateId, "portfolio_draft_callback");
      return Response.json({ ok: true });
    }

    if (update.callback_query?.data) {
      await dispatchCallback({
        callbackId: update.callback_query.id,
        callbackData: update.callback_query.data,
        userId: update.callback_query.from.id,
        chatId: update.callback_query.message.chat.id,
        messageId: update.callback_query.message.message_id,
        updateId,
        startedAt,
      });
      return Response.json({ ok: true });
    }

    const message = update.message;
    if (!message) {
      await markUpdateCompleted(updateId, "ignored_no_message");
      return Response.json({ ok: true });
    }

    const chatId = message.chat.id;
    currentChatId = chatId;

    sendTelegramChatAction(chatId, "typing").catch(() => {});

    // A PDF sent as a file is a bank statement to check against the ledger.
    if (message.document && isPdfDocument(message.document)) {
      await handleStatementPdf(
        {
          chatId,
          userId: message.from.id,
          fileId: message.document.file_id,
          fileSize: message.document.file_size,
          updateId,
        },
        createDefaultReconcileDeps()
      );
      return Response.json({ ok: true });
    }

    if (message.photo?.length) {
      const largestPhoto = message.photo[message.photo.length - 1];
      const photoCaption = message.caption?.trim() ?? "";
      const mediaGroupId = message.media_group_id;

      if (mediaGroupId) {
        cleanupCompletedMediaGroups();

        if (recentlyCompletedMediaGroups.has(mediaGroupId)) {
          await markUpdateCompleted(updateId, "media_group_late_duplicate");
          return Response.json({ ok: true });
        }

        let batch = mediaGroupBatches.get(mediaGroupId);
        const isNewGroup = !batch;

        if (!batch) {
          let resolveDone!: (handled: boolean) => void;
          const donePromise = new Promise<boolean>((resolve) => {
            resolveDone = resolve;
          });

          batch = {
            mediaGroupId,
            chatId,
            userId: message.from.id,
            messageIds: [message.message_id],
            fileIds: [largestPhoto.file_id],
            instruction: photoCaption,
            updateIds: [updateId],
            lastReceivedAt: Date.now(),
            donePromise,
            resolveDone,
          };
          mediaGroupBatches.set(mediaGroupId, batch);
        } else {
          if (!batch.fileIds.includes(largestPhoto.file_id)) {
            batch.fileIds.push(largestPhoto.file_id);
          }
          if (!batch.messageIds.includes(message.message_id)) {
            batch.messageIds.push(message.message_id);
          }
          if (!batch.updateIds.includes(updateId)) {
            batch.updateIds.push(updateId);
          }
          if (!batch.instruction && photoCaption) {
            batch.instruction = photoCaption;
          }
          batch.lastReceivedAt = Date.now();
        }

        if (!isNewGroup) {
          try {
            await batch.donePromise;
          } catch {}
          await markUpdateCompleted(updateId, "media_group_follower");
          return Response.json({ ok: true });
        }

        // Leader waits for sister updates in album
        const MAX_WAIT_MS = 2500;
        const QUIET_PERIOD_MS = 600;
        const waitStart = Date.now();

        while (Date.now() - waitStart < MAX_WAIT_MS) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          if (Date.now() - batch.lastReceivedAt >= QUIET_PERIOD_MS) {
            break;
          }
        }

        try {
          const handled = await processAssistantImages({
            chatId: batch.chatId,
            userId: batch.userId,
            fileIds: batch.fileIds,
            instruction: batch.instruction,
            updateId,
          });
          recentlyCompletedMediaGroups.set(mediaGroupId, Date.now());
          batch.resolveDone(handled);
        } catch (albumErr) {
          batch.resolveDone(false);
          throw albumErr;
        } finally {
          mediaGroupBatches.delete(mediaGroupId);
        }

        return Response.json({ ok: true });
      }

      const handled = await processAssistantImages({
        chatId,
        userId: message.from.id,
        fileIds: [largestPhoto.file_id],
        instruction: photoCaption,
        updateId,
      });

      if (handled) {
        return Response.json({ ok: true });
      }
    }

    let text = (message.text || message.caption)?.trim() ?? "";
    let inputMode: InputMode = "text";

    if (!text && (message.voice || message.audio)) {
      const audioObj = message.voice || message.audio;
      if (audioObj) {
        try {
          const transcription = await handleVoiceNoteAction({
            chatId,
            fileId: audioObj.file_id,
            mimeType: audioObj.mime_type,
          });

          if (!transcription) {
            await markUpdateCompleted(updateId, "voice_empty");
            return Response.json({ ok: true });
          }

          text = transcription;
          inputMode = "voice";
        } catch (voiceError) {
          log("telegram.voice_transcribe.failed", {
            updateId,
            error: errorText(voiceError),
          });
          await markUpdateFailed(updateId, errorText(voiceError));
          return Response.json({ ok: true });
        }
      }
    }

    if (!text) {
      await markUpdateCompleted(updateId, "ignored_no_text");
      return Response.json({ ok: true });
    }

    // A reply to a portfolio draft's Edit prompt is the regeneration note, not a chat turn.
    const draftNoteId = parseNotePromptId(message.reply_to_message?.text);
    if (draftNoteId) {
      await handleDraftNote(
        { draftId: draftNoteId, text, userId: message.from.id, chatId },
        createDefaultDraftDeps()
      );
      await markUpdateCompleted(updateId, "portfolio_draft_note");
      return Response.json({ ok: true });
    }

    logChatMessage({
      messageId: message.message_id,
      userId: message.from.id,
      role: "user",
      text,
      actionType: message.voice || message.audio ? "voice_transcribed" : "incoming_text",
    }).catch((error) => log("telegram.webhook.chat_log_failed", { updateId, error: errorText(error) }));

    // EGO: deterministic commands and workout shortcuts first, then the tool-calling orchestrator.
    const egoResult = await handleEgoText({ message, chatId, updateId, text, inputMode });
    if (egoResult.completionStatus) {
      await markUpdateCompleted(updateId, egoResult.completionStatus);
    }
    return Response.json({ ok: true });
  } catch (error) {
    const message = errorText(error);
    log("telegram.webhook.failed", { updateId, error: message });

    if (updateId !== null) {
      try {
        await markUpdateFailed(updateId, message);
      } catch (markError) {
        log("telegram.webhook.mark_failed_error", { updateId, error: errorText(markError) });
      }
    }

    await reportError("telegram.webhook.failed", error, updateId !== null ? `update ${updateId}` : undefined);

    if (currentChatId) {
      try {
        await sendTelegramMessage(
          currentChatId,
          "⚠️ Sorry, I ran into an issue processing that. Please try again."
        );
      } catch {}
    }

    return Response.json({ ok: false, error: message }, { status: 200 });
  } finally {
    if (updateId !== null) {
      inFlightTelegramUpdateIds.delete(updateId);
    }
  }
}