import { createHmac } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import WhatsAppProvider from "./whatsapp-provider";

const validConfig = {
  enabled: true,
  phoneNumberId: "123456789",
  businessAccountId: "987654321",
  appSecret: "app-secret",
  verifyToken: "verify-token",
  accessToken: "access-token",
  userEmailMap: {
    "15551234567": "user@example.com",
  },
};

const webhookPayload = {
  object: "whatsapp_business_account",
  entry: [
    {
      id: "987654321",
      changes: [
        {
          field: "messages",
          value: {
            metadata: {
              phone_number_id: "123456789",
            },
            contacts: [
              {
                wa_id: "15551234567",
                profile: { name: "Test User" },
              },
            ],
            messages: [
              {
                id: "wamid.test-message",
                from: "15551234567",
                timestamp: "1710000000",
                type: "text",
                text: { body: "Hello Archestra" },
              },
            ],
          },
        },
      ],
    },
  ],
};

describe("WhatsAppProvider", () => {
  test("verifies Meta webhook challenge tokens", () => {
    const provider = new WhatsAppProvider(validConfig);

    expect(
      provider.handleValidationChallenge({
        "hub.mode": "subscribe",
        "hub.verify_token": "verify-token",
        "hub.challenge": "challenge-value",
      }),
    ).toBe("challenge-value");

    expect(
      provider.handleValidationChallenge({
        "hub.mode": "subscribe",
        "hub.verify_token": "wrong-token",
        "hub.challenge": "challenge-value",
      }),
    ).toBeNull();
  });

  test("validates x-hub-signature-256 with the app secret", async () => {
    const provider = new WhatsAppProvider(validConfig);
    const rawBody = JSON.stringify(webhookPayload);
    const signature = `sha256=${createHmac("sha256", validConfig.appSecret)
      .update(rawBody)
      .digest("hex")}`;

    await expect(
      provider.validateWebhookRequest(rawBody, {
        "x-hub-signature-256": signature,
      }),
    ).resolves.toBe(true);

    await expect(
      provider.validateWebhookRequest(rawBody, {
        "x-hub-signature-256": "sha256=bad",
      }),
    ).resolves.toBe(false);
  });

  test("parses WhatsApp text messages into ChatOps messages", async () => {
    const provider = new WhatsAppProvider(validConfig);

    const message = await provider.parseWebhookNotification(webhookPayload, {});

    expect(message).toMatchObject({
      messageId: "wamid.test-message",
      channelId: "15551234567",
      workspaceId: "123456789",
      threadId: "15551234567",
      senderId: "15551234567",
      senderName: "Test User",
      text: "Hello Archestra",
      rawText: "Hello Archestra",
      isThreadReply: false,
      metadata: {
        channelType: "im",
        phoneNumberId: "123456789",
        provider: "whatsapp",
      },
    });
  });

  test("sends replies through the WhatsApp Cloud API", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ messages: [{ id: "sent-message-id" }] }),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new WhatsAppProvider(validConfig);

    const messageId = await provider.sendReply({
      originalMessage: {
        messageId: "incoming",
        channelId: "15551234567",
        workspaceId: "123456789",
        threadId: "15551234567",
        senderId: "15551234567",
        senderName: "Test User",
        text: "Hello",
        rawText: "Hello",
        timestamp: new Date(),
        isThreadReply: false,
      },
      text: "Hi back",
    });

    expect(messageId).toBe("sent-message-id");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://graph.facebook.com/v20.0/123456789/messages",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer access-token",
          "Content-Type": "application/json",
        }),
      }),
    );
  });
});
