import { createHmac, timingSafeEqual } from "node:crypto";
import logger from "@/logging";
import type {
  AddApprovalRequestFormOptions,
  ChatOpsProvider,
  ChatOpsProviderType,
  ChatReplyOptions,
  ChatThreadMessage,
  ChatThreadMessageFile,
  DiscoveredChannel,
  IncomingChatMessage,
  ThreadHistoryParams,
  UpdateApprovalRequestOptions,
  WhatsAppDbConfig,
} from "@/types";

const GRAPH_API_VERSION = "v20.0";

class WhatsAppProvider implements ChatOpsProvider {
  readonly providerId: ChatOpsProviderType = "whatsapp";
  readonly displayName = "WhatsApp";

  private config: WhatsAppDbConfig;

  constructor(whatsAppConfig: WhatsAppDbConfig) {
    this.config = whatsAppConfig;
  }

  isConfigured(): boolean {
    return Boolean(
      this.config.enabled &&
        this.config.phoneNumberId &&
        this.config.appSecret &&
        this.config.verifyToken &&
        this.config.accessToken,
    );
  }

  async initialize(): Promise<void> {
    if (!this.isConfigured()) {
      logger.info("[WhatsAppProvider] Not configured, skipping initialization");
      return;
    }
    logger.info("[WhatsAppProvider] Configured for Cloud API webhooks");
  }

  async cleanup(): Promise<void> {
    logger.info("[WhatsAppProvider] Cleaned up");
  }

  async validateWebhookRequest(
    rawBody: unknown,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<boolean> {
    const signature = getHeader(headers, "x-hub-signature-256");
    if (typeof rawBody !== "string" || !signature) {
      logger.warn("[WhatsAppProvider] Missing raw body or signature header");
      return false;
    }

    const expectedSignature = `sha256=${createHmac("sha256", this.config.appSecret).update(rawBody).digest("hex")}`;
    try {
      const actualBuffer = Buffer.from(signature, "utf8");
      const expectedBuffer = Buffer.from(expectedSignature, "utf8");
      if (actualBuffer.length !== expectedBuffer.length) {
        logger.warn("[WhatsAppProvider] Signature length mismatch");
        return false;
      }
      return timingSafeEqual(actualBuffer, expectedBuffer);
    } catch {
      logger.warn("[WhatsAppProvider] Signature comparison failed");
      return false;
    }
  }

  handleValidationChallenge(payload: unknown): unknown | null {
    const query = payload as {
      "hub.mode"?: string;
      "hub.verify_token"?: string;
      "hub.challenge"?: string;
    };

    if (
      query?.["hub.mode"] === "subscribe" &&
      query["hub.verify_token"] === this.config.verifyToken &&
      query["hub.challenge"]
    ) {
      return query["hub.challenge"];
    }

    return null;
  }

  async parseWebhookNotification(
    payload: unknown,
    _headers: Record<string, string | string[] | undefined>,
  ): Promise<IncomingChatMessage | null> {
    const message = findFirstWhatsAppMessage(payload as WhatsAppWebhookPayload);
    if (!message) return null;

    if (message.type !== "text" || !message.text?.body) {
      return null;
    }

    const senderId = message.from || "unknown";
    const contactName = message.contactName || senderId;
    const phoneNumberId = message.phoneNumberId || this.config.phoneNumberId;

    return {
      messageId: message.id || `whatsapp-${Date.now()}`,
      channelId: senderId,
      workspaceId: phoneNumberId,
      threadId: senderId,
      senderId,
      senderName: contactName,
      text: message.text.body.trim(),
      rawText: message.text.body,
      timestamp: message.timestamp
        ? new Date(Number.parseInt(message.timestamp, 10) * 1000)
        : new Date(),
      isThreadReply: false,
      metadata: {
        channelType: "im",
        phoneNumberId,
        provider: "whatsapp",
      },
    };
  }

  async sendReply(options: ChatReplyOptions): Promise<string> {
    const text = options.footer
      ? `${options.text}\n\n${options.footer}`
      : options.text;
    const response = await this.sendCloudApiMessage({
      body: {
        messaging_product: "whatsapp",
        to: options.originalMessage.channelId,
        type: "text",
        text: { body: text },
      },
    });

    return response.messages?.[0]?.id || "";
  }

  async addApprovalRequestForm(
    options: AddApprovalRequestFormOptions,
  ): Promise<void> {
    await this.sendReply({
      originalMessage: options.originalMessage,
      text: `Approval requested for ${options.toolName}. WhatsApp approval actions are not supported yet; please approve or decline from Archestra.`,
    });
  }

  async updateApprovalRequest(
    _options: UpdateApprovalRequestOptions,
  ): Promise<void> {
    // WhatsApp Cloud API does not support editing previously-sent messages.
  }

  async getThreadHistory(
    _params: ThreadHistoryParams,
  ): Promise<ChatThreadMessage[]> {
    return [];
  }

  async getUserEmail(userId: string): Promise<string | null> {
    const map = this.config.userEmailMap ?? {};
    return map[userId] ?? map[normalizePhone(userId)] ?? null;
  }

  async getUserName(userId: string): Promise<string | null> {
    return userId;
  }

  async getChannelName(channelId: string): Promise<string | null> {
    return `WhatsApp ${channelId}`;
  }

  parseInteractivePayload(payload: unknown): {
    agentId: string;
    channelId: string;
    workspaceId: string | null;
    threadTs?: string;
    userId: string;
    userName: string;
    responseUrl: string;
  } | null {
    const message = findFirstWhatsAppMessage(payload as WhatsAppWebhookPayload);
    const interactiveId =
      message?.interactive?.button_reply?.id ||
      message?.interactive?.list_reply?.id;
    if (!message || !interactiveId?.startsWith("agent:")) {
      return null;
    }

    const senderId = message.from || "unknown";
    return {
      agentId: interactiveId.slice("agent:".length),
      channelId: senderId,
      workspaceId: message.phoneNumberId || this.config.phoneNumberId,
      threadTs: senderId,
      userId: senderId,
      userName: message.contactName || senderId,
      responseUrl: "",
    };
  }

  async sendAgentSelectionCard(params: {
    message: IncomingChatMessage;
    agents: { id: string; name: string }[];
    isWelcome: boolean;
  }): Promise<void> {
    const rows = params.agents.slice(0, 10).map((agent) => ({
      id: `agent:${agent.id}`,
      title: agent.name.slice(0, 24),
    }));

    if (rows.length === 0) {
      await this.sendReply({
        originalMessage: params.message,
        text: "No agents are available yet.",
      });
      return;
    }

    await this.sendCloudApiMessage({
      body: {
        messaging_product: "whatsapp",
        to: params.message.channelId,
        type: "interactive",
        interactive: {
          type: "list",
          body: {
            text: params.isWelcome
              ? "Choose the default agent for this WhatsApp conversation."
              : "Choose a new agent for this WhatsApp conversation.",
          },
          action: {
            button: "Choose agent",
            sections: [{ title: "Agents", rows }],
          },
        },
      },
    });
  }

  getWorkspaceId(): string | null {
    return this.config.phoneNumberId || null;
  }

  getWorkspaceName(): string | null {
    return this.config.businessAccountId || null;
  }

  hasMissingScopes(): boolean {
    return false;
  }

  async notifyMissingScopes(_message: IncomingChatMessage): Promise<void> {}

  async downloadFiles(
    _files: ChatThreadMessageFile[],
  ): Promise<NonNullable<IncomingChatMessage["attachments"]>> {
    return [];
  }

  async discoverChannels(_context: unknown): Promise<DiscoveredChannel[]> {
    return [];
  }

  private async sendCloudApiMessage(params: {
    body: Record<string, unknown>;
  }): Promise<{ messages?: Array<{ id?: string }> }> {
    const response = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${this.config.phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(params.body),
      },
    );

    const body = (await response.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string };
    };

    if (!response.ok) {
      logger.warn(
        { status: response.status, error: body.error?.message },
        "[WhatsAppProvider] Failed to send Cloud API message",
      );
      throw new Error(
        body.error?.message || "WhatsApp Cloud API request failed",
      );
    }

    return body;
  }
}

export default WhatsAppProvider;

export async function validateWhatsAppCloudApiCredentials(config: {
  phoneNumberId: string;
  accessToken: string;
}): Promise<void> {
  const response = await fetch(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/${config.phoneNumberId}?fields=id,display_phone_number`,
    { headers: { Authorization: `Bearer ${config.accessToken}` } },
  );
  if (!response.ok) {
    throw new Error("Could not authenticate with WhatsApp Cloud API");
  }
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  key: string,
): string | undefined {
  const value = headers[key] || headers[key.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

function normalizePhone(value: string): string {
  return value.replace(/[^\d]/g, "");
}

function findFirstWhatsAppMessage(
  payload: WhatsAppWebhookPayload,
): WhatsAppMessage | null {
  for (const entry of payload?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const contactByWaId = new Map(
        (change.value?.contacts ?? []).map((contact) => [
          contact.wa_id,
          contact.profile?.name,
        ]),
      );
      for (const message of change.value?.messages ?? []) {
        return {
          ...message,
          contactName: contactByWaId.get(message.from),
          phoneNumberId: change.value?.metadata?.phone_number_id,
        };
      }
    }
  }
  return null;
}

interface WhatsAppWebhookPayload {
  entry?: Array<{
    changes?: Array<{
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: Array<{
          wa_id: string;
          profile?: { name?: string };
        }>;
        messages?: WhatsAppMessage[];
      };
    }>;
  }>;
}

interface WhatsAppMessage {
  id?: string;
  from: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  interactive?: {
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string };
  };
  contactName?: string;
  phoneNumberId?: string;
}
