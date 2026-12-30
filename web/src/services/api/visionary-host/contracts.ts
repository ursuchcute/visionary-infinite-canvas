export type VisionaryHostFeatureFlags = {
    image: boolean;
    text: boolean;
    imageDeliveryAck?: boolean;
    referenceImageDirectUpload?: boolean;
    video?: boolean;
};

export type VisionaryHostUser = {
    id: string;
    name?: string;
    credits: number;
};

export type VisionaryHostImageModel = {
    id: string;
    label?: string;
    ratios?: string[];
    imageSizes?: string[];
    qualitiesBySize?: Record<string, string[]>;
    qualities?: string[];
};

export type VisionaryHostTextModel = {
    key: string;
    label?: string;
    description?: string;
};

export type VisionaryHostBootstrap = {
    video?: { models: VisionaryHostVideoModel[]; defaultModel: string };
    protocolVersion: 1;
    releaseVersion: string;
    storageNamespace: string;
    user: VisionaryHostUser;
    features: VisionaryHostFeatureFlags;
    image: {
        models: VisionaryHostImageModel[];
        defaultModel: string;
        defaults?: {
            ratio?: string;
            imageSize?: string;
            quality?: string;
            optimizeChineseText?: boolean;
        };
    };
    text: {
        models: VisionaryHostTextModel[];
        defaultModel: string;
    };
};

export type VisionaryHostVideoModel = {
    id: string;
    label: string;
    maintenanceEnabled?: boolean;
    acceptingSubmissions: boolean;
    config: { resolutions: string[]; aspectRatios: string[]; durationMin: number; durationMax: number; max1080Duration: number; imageMax: number };
    creditRules: { resolution: string; credits: number | null; unit: string }[];
};

export type VisionaryHostExchangeResponse = {
    bootstrap?: VisionaryHostBootstrap;
    ok: true;
    expiresAt: string;
};

export type VisionaryHostRequestContext = {
    clientOperationId: string;
    projectId: string;
    nodeId: string;
};

export type VisionaryHostImageRequest = VisionaryHostRequestContext & {
    clientReleaseVersion?: string;
    prompt: string;
    model: string;
    ratio: string;
    imageSize: string;
    quality: string;
    complexity?: string;
    optimizeChineseText: boolean;
    referenceGenerationIds?: string[];
    referenceImageRefs?: string[];
};

export type VisionaryHostReferenceUploadTicket = {
    index: number;
    filename: string | null;
    uploadUrl: string;
    storageRef: string;
    headers?: Record<string, string>;
    maxBytes: number;
    expiresSeconds: number;
    reused?: boolean;
};

export type VisionaryHostReferenceUploadResponse = {
    uploads: VisionaryHostReferenceUploadTicket[];
};

export type VisionaryHostImageQuote = {
    estimatedCredits: number;
    remainingCredits?: number;
};

export type VisionaryHostBilling = {
    state: "reserved" | "settled" | "refunded" | "failed";
    reservedCredits: number;
    chargedCredits: number;
    refundedCredits: number;
    remainingCredits?: number;
};

export type VisionaryHostImageItem = {
    generationId: string;
    url: string;
};

export type VisionaryHostImageResponse = {
    operationId: string;
    status?: string;
    retryAfterSeconds?: number;
    images: VisionaryHostImageItem[];
    billing: VisionaryHostBilling;
};

export type VisionaryHostImageRecoveryResult = {
    operationId: string;
    status: "not_found" | "pending" | "failed" | "completed" | "success" | "fallback_review";
    id?: string;
    imageUrl?: string;
    previewImageUrl?: string;
    chargedCredits?: number;
    fallbackReviewCredits?: number;
    error?: string;
    retryAfterSeconds?: number;
};

export type VisionaryHostImageRecoveryResponse = {
    success: true;
    retryAfterSeconds?: number;
    results: VisionaryHostImageRecoveryResult[];
    credits?: number;
};

export type VisionaryHostImageDeliveryAckRequest = {
    clientOperationId: string;
    generationId: string;
    clientReleaseVersion: string;
};

export type VisionaryHostImageDeliveryAckResponse = {
    success: true;
    data: {
        clientDeliveredAt: string;
        clientReleaseVersion: string | null;
        firstAcknowledgement: boolean;
    };
};

export type VisionaryHostTextCapabilities = {
    enabled: boolean;
    billingEnabled: boolean;
    defaultModel: string;
    models: VisionaryHostTextModel[];
    maxOutputTokens?: number;
};

export type VisionaryHostTextConversation = {
    id: string;
    modelKey: string;
};

export type VisionaryHostTextRun = {
    runId: string;
    reservation?: {
        reservedCredits?: number;
        remainingCredits?: number;
    } | null;
};

export type VisionaryHostSseFrame = {
    id?: string;
    event: string;
    data: Record<string, unknown>;
};

export type VisionaryCanvasReadyMessage = {
    type: "visionary.canvas.ready";
    protocolVersion: 1;
    nonce: string;
};

export type VisionaryCanvasConnectMessage = {
    type: "visionary.canvas.connect";
    protocolVersion: 1;
    nonce: string;
};

export type VisionaryCanvasPortReadyMessage = {
    type: "visionary.canvas.port-ready";
    protocolVersion: 1;
    nonce: string;
};

export type VisionaryCanvasSessionEstablishedMessage = {
    type: "visionary.canvas.session.established";
    protocolVersion: 1;
    nonce: string;
};

export type VisionaryCanvasNavigateHomeMessage = {
    type: "visionary.canvas.navigate-home";
    protocolVersion: 1;
    nonce: string;
};

export type VisionaryCanvasNavigateHomeAckMessage = {
    type: "visionary.canvas.navigate-home.ack";
    protocolVersion: 1;
    nonce: string;
};

export type VisionaryCanvasTicketMessage = {
    type: "visionary.canvas.ticket";
    protocolVersion: 1;
    nonce: string;
    ticket: string;
    expiresAt: string;
};

export type VisionaryCanvasPortMessage =
    | VisionaryCanvasTicketMessage
    | VisionaryCanvasNavigateHomeAckMessage
    | {
          type: "visionary.canvas.credits.updated";
          protocolVersion: 1;
          nonce: string;
          credits?: number;
      }
    | {
          type: "visionary.canvas.session.invalid";
          protocolVersion: 1;
          nonce: string;
          reason?: string;
      }
    | {
          type: "visionary.canvas.session.closed";
          protocolVersion: 1;
          nonce: string;
          reason?: string;
      };
