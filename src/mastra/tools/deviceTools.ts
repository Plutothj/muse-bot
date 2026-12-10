import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { invokeDeviceTool } from '../../ws/deviceHub.js';
import { getApproval } from '../../storage/spaces.js';
import { recordAction } from '../../services/rollbackEngine.js';

/**
 * Cloud → phone tool bridge.
 *
 * Every tool here maps onto a capability the Android app implements. The hub
 * routes the call to the primary device and awaits its answer, so the agent can
 * use phone capabilities as ordinary tool calls.
 */

const DEVICE_TOOLS = [
  'device.get_device_status',
  'device.get_current_city',
  'device.get_precise_location',
  'device.location_diagnostics',
  'device.read_health_summary',
  'device.schedule_local_reminder',
  'device.open_deep_link',
  'device.speak_briefing',
  'device.update_live_activity',
  'device.save_parking_pin',
  'device.create_shopping_checklist',
  'device.toggle_checklist_item',
  'device.calendar_list_events',
  'device.calendar_upsert_event',
  'device.calendar_delete_event',
  'device.set_alarm_or_timer',
  'device.get_alarms',
  'device.search_contact',
  'device.send_sms',
  'device.place_call',
  'device.reply_notification',
  'device.get_usage_summary',
  'device.read_call_log',
  'device.list_installed_apps',
  'device.read_recent_screenshot',
  'device.read_clipboard',
  'device.read_ui_tree',
  'device.android_phone_use',
  'device.android_permission_status',
] as const;

/** These must have an approved approval row before the phone will run them. */
const APPROVAL_GATED = new Set([
  'device.reply_notification',
  'device.calendar_delete_event',
  // Reaching a third party or placing a call always needs a confirmation.
  'device.send_sms',
  'device.place_call',
]);

/**
 * Numbers the cloud refuses to dial, mirroring `PhoneCommsHelper.kt`.
 *
 * The phone validates these too, and that is the layer that actually matters —
 * it is the one that can place a call. This copy exists so an emergency number
 * never even reaches the device: a defence in depth on the one action where
 * being wrong is unrecoverable. Keep the two lists identical.
 */
const EMERGENCY_NUMBERS = new Set([
  '110', '119', '120', '122', // mainland China
  '112', // GSM international
  '911', '999', '000', // US / UK / AU
]);

/** Premium / billed service prefixes (mainland). */
const PREMIUM_PREFIXES = ['400', '95', '96', '168'];

/** Returns a refusal reason, or null when the number is safe to use. */
export function screenNumber(raw: unknown): string | null {
  const number = String(raw ?? '').trim();
  if (!number) return '号码为空';
  // The local PII shield sends `[PHONE_1]`; the phone restores the real number
  // and re-runs the emergency/premium screen in Kotlin before dialing. Server-
  // side digit screening cannot see through the placeholder.
  if (/^\[(?:PHONE|PERSON|ADDR|ID|BANK|EMAIL)_\d+\]$/.test(number)) return null;
  const digits = number.replace(/\D/g, '');
  if (digits.length < 3) return '号码太短，无法识别';
  if (digits.length > 20) return '号码过长，无法识别';

  // Compare the national significant part so "+86110" is caught as 110.
  const national = digits.replace(/^86/, '').replace(/^0/, '');
  if (EMERGENCY_NUMBERS.has(national) || EMERGENCY_NUMBERS.has(digits)) {
    return '紧急号码必须由你本人手动拨打，Muse 不会代为呼出';
  }
  if (PREMIUM_PREFIXES.some((prefix) => digits.startsWith(prefix))) {
    return '该号码可能是付费服务号，请手动确认后再拨';
  }
  return null;
}

const deviceToolSchema = z.object({
  tool: z.enum(DEVICE_TOOLS).describe('Which device capability to invoke'),
  args: z
    .record(z.string(), z.unknown())
    .default({})
    .describe(
      'Tool-specific arguments。' +
        ' device.search_contact: { query }（query 只填人名，如「张三」；不要传整句话、不要带「的手机号」这类修饰，工具会返回该联系人的全部号码与邮箱）；' +
        ' device.send_sms: { phoneNumber, body, subscriptionId? }（必须先 search_contact 拿到确定号码；body 为纯文本；工具强制要求 approvalId）；' +
        ' device.place_call: { phoneNumber, mode: "direct_call" | "dialer_only", speakerphone? }（同样需要 approvalId；紧急号码会被原生层直接拒绝）；' +
        ' device.schedule_local_reminder: { title, body?, atIso }（atIso 为 ISO 时间，缺省则 60 秒后）；' +
        ' device.set_alarm_or_timer: { mode?: "alarm" | "timer", hour?: 0-23, minute?: 0-59, durationSec?: number, label?: string, skipUi?: boolean }（设置系统闹钟或倒计时）；' +
        ' device.get_alarms: {}（查询下一次触发的系统闹钟及 Muse 最近设置的闹钟记录）；' +
        ' device.speak_briefing: { text }（会把 text 真正读出来）；' +
        ' device.create_shopping_checklist: { title, items: string[] }（items 必填）；' +
        ' device.toggle_checklist_item: { checklistId, itemId }；' +
        ' device.open_deep_link: { url }；' +
        ' device.read_call_log: { limit?, type?: "missed" | "all" }（未接来电默认 type=missed；只读，不需要 approvalId）；' +
        ' device.list_installed_apps: { query? }（返回可启动应用的名称与包名，用于精准打开目标 App）；' +
        ' device.read_recent_screenshot: {}（读取最新一张截图并在本机 OCR，返回识别文字，不生成 approvalId）；' +
        ' device.read_clipboard: {}（读取当前剪贴板文本预览；Muse 在前台时可以读取，用户主动询问剪贴板内容时直接调用，不生成 approvalId；验证码/密码类内容会被原生层拒绝）；' +
        ' device.read_ui_tree: {}（读取手机当前前台界面的压缩控件树，返回 nodeId/text/bounds/clickable/editable，操作屏幕前先调用）；' +
        ' device.android_phone_use: { actions: [{ action: "open_app"|"click_node"|"tap"|"type_text"|"global"|"swipe"|"wait"|"request_human_takeover"|"done", packageName?, nodeId?, x?, y?, text?, key?: "BACK"|"HOME"|"RECENTS", startX?, startY?, endX?, endY?, durationMs? }] }（先 read_ui_tree 再逐小步执行，执行后会返回最新屏幕节点）；' +
        ' device.location_diagnostics: {}（定位失败时先调用：返回权限、总开关、GPS/网络可用性、最后缓存年龄与本次读取结果）',
    ),
  approvalId: z
    .string()
    .optional()
    .describe('Required for sensitive tools: the approval id the user just granted'),
});

export const callAndroidDevice = createTool({
  id: 'call_android_device',
  description:
    'Invoke a capability on the user’s Android phone: current battery/charging/device model (device.get_device_status), current city from GPS (device.get_current_city), precise coordinates, calendar, alarms, contacts, SMS, phone calls, notification reply, usage stats, or accessibility automation. ' +
    'Whenever the user asks about their phone’s battery, charging state, device model, or which city they are in right now, call these device tools instead of answering from the context snapshot — the snapshot is only refreshed periodically and can be out of date. ' +
    'Sensitive tools (reply_notification, calendar_delete_event, send_sms, place_call) require an approvalId created by request_user_approval first. ' +
    'For send_sms / place_call: always call search_contact first and use the exact number it returned — never guess or reconstruct a number from memory. ' +
    'When a device tool fails, read its message before retrying: a result saying the user has not granted a permission (e.g. 通讯录权限) will not change no matter how many times you call it — tell the user what to enable instead of re-issuing the call.',
  inputSchema: deviceToolSchema,
  outputSchema: z.object({
    ok: z.boolean(),
    message: z.string(),
    data: z.unknown().optional(),
  }),
  execute: async (input) => {
    if (APPROVAL_GATED.has(input.tool)) {
      if (!input.approvalId) {
        return {
          ok: false,
          message: `${input.tool} 需要先通过 request_user_approval 获得用户批准，再携带 approvalId 调用`,
        };
      }
      const approval = await getApproval(input.approvalId);
      if (!approval || approval.status !== 'approved') {
        return { ok: false, message: '审批未通过或已过期，已拒绝下发该指令' };
      }
    }

    // Number screening happens before anything leaves the server, so an
    // emergency or premium number is refused even if the phone is offline or
    // its own guard were ever weakened.
    if (input.tool === 'device.send_sms' || input.tool === 'device.place_call') {
      const refusal = screenNumber((input.args as Record<string, unknown>).phoneNumber);
      if (refusal) return { ok: false, message: refusal };
    }

    try {
      const gated = APPROVAL_GATED.has(input.tool);
      const result = await invokeDeviceTool({
        tool: input.tool,
        args: input.args,
        // The bit the native layer requires before it will act.
        requiresUserConfirm: gated,
        // Approval was already verified above, so the phone must not ask again.
        preApproved: gated,
      });

      // Calendar writes are reversible, so they need an audit row: without a
      // `calendar_upsert` record the undo path existed but could never fire.
      // The "before" state is whatever the phone reported for this event.
      if (result.ok && input.tool === 'device.calendar_upsert_event') {
        const args = input.args as Record<string, unknown>;
        const data = (result.result as { data?: Record<string, unknown> } | undefined)?.data ?? {};
        const eventId = String(data.eventId ?? args.eventId ?? '');
        const existed = Boolean(args.eventId);
        void recordAction({
          actionType: 'calendar_upsert',
          summary: existed ? `修改日程：${String(args.title ?? '')}` : `新建日程：${String(args.title ?? '')}`,
          before: existed
            ? {
                existed: true,
                eventId,
                title: args.titleSnapshot ?? args.title,
                startDateIso: args.startDateIso,
                endDateIso: args.endDateIso,
                location: args.location,
                notes: args.notes,
              }
            : { existed: false, eventId, title: args.title },
          after: { eventId, title: args.title, startDateIso: args.startDateIso },
        }).catch((error) => console.warn('[deviceTools] calendar audit failed', error));
      }

      if (result.ok && input.tool === 'device.calendar_delete_event') {
        const args = input.args as Record<string, unknown>;
        void recordAction({
          actionType: 'calendar_upsert',
          summary: `删除日程：${String(args.titleSnapshot ?? args.eventId ?? '')}`,
          // Unrecoverable from here: the agent only knows the id, and the phone
          // does not return the deleted fields. Logged as irreversible so the
          // UI never offers a button that cannot work.
          reversible: false,
          before: { existed: true, eventId: String(args.eventId ?? '') },
        }).catch((error) => console.warn('[deviceTools] calendar delete audit failed', error));
      }

      // Outbound comms are irreversible — no undo can unsend a message or hang
      // up a call the other person already answered. They still get an audit row
      // so the activity console can show exactly what was sent, to whom, and
      // under which approval.
      if (result.ok && (input.tool === 'device.send_sms' || input.tool === 'device.place_call')) {
        const args = input.args as Record<string, unknown>;
        const isSms = input.tool === 'device.send_sms';
        void recordAction({
          actionType: isSms ? 'sms_sent' : 'call_placed',
          summary: isSms
            ? `发送短信至 ${String(args.phoneNumber ?? '')}：${String(args.body ?? '').slice(0, 40)}`
            : `拨打电话 ${String(args.phoneNumber ?? '')}`,
          reversible: false,
          before: null,
          after: {
            phoneNumber: args.phoneNumber,
            ...(isSms ? { body: args.body } : { mode: args.mode ?? 'direct_call' }),
            approvalId: input.approvalId,
          },
        }).catch((error) => console.warn('[deviceTools] comms audit failed', error));
      }

      return {
        ok: result.ok,
        message: String((result.result as { message?: string } | undefined)?.message ?? (result.ok ? 'ok' : result.error ?? 'failed')),
        data: result.result,
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : '设备调用失败',
      };
    }
  },
});

export const deviceTools = {
  call_android_device: callAndroidDevice,
};
