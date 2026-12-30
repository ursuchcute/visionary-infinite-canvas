import { modelMatchesCapability, modelOptionName, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";

const versions: Record<string, [string, string]> = {
    "gpt-image-2.5-flare": ["GPT Image 2.5", "Flare"],
    "gpt-image-2.5-sunburst": ["GPT Image 2.5", "Sunburst"],
    "gpt-image-2.6-flare": ["GPT Image 2.6", "Flare"],
    "gpt-image-2.6-sunburst": ["GPT Image 2.6", "Sunburst"],
    "seedream-5.0-flash": ["Seedream", "5.0 Flash"],
    "seedream-5.0": ["Seedream", "5.0 Pro"],
    "seedream-5.5": ["Seedream", "5.5"],
    "seedream-5.5-高速": ["Seedream", "5.5 高速"],
};

export function imageFamily(value: string) {
    return versions[modelOptionName(value)]?.[0];
}

// Keep a real selectable ID for every family, including a saved non-default variant.
export function familyChoices(options: string[], current: string) {
    const choices = new Map<string, string>();
    for (const option of options) {
        const family = imageFamily(option) || option;
        if (!choices.has(family) || current === option) choices.set(family, option);
    }
    return Array.from(choices.values());
}

export function imageVersions(config: AiConfig, current: string) {
    const family = imageFamily(current);
    if (!family) return [];
    return selectableModelsByCapability(config, "image")
        .filter(model => imageFamily(model) === family)
        .map(value => ({ value, label: versions[modelOptionName(value)][1] }));
}

// A saved image node must not run the default model if its version goes offline.
// Config nodes can also contain a model from another mode after switching modes.
export function hostedImageSelection(config: AiConfig, saved?: string) {
    if (saved && modelMatchesCapability(config, saved, "image")) return saved;
    if (saved && /^(seedream-|gpt-image-|grok-imagine-image-|gemini-nano-banana-|nano[-_]banana)/i.test(modelOptionName(saved))) return "";
    return config.imageModel || "";
}
