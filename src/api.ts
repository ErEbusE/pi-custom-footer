/**
 * Public SDK exports for plugins integrating with pi-custom-footer.
 */

export {
	BUILT_IN_DEFAULTS,
	BUILT_IN_TAGS,
	CUSTOM_FOOTER_API_SYMBOL,
	CUSTOM_FOOTER_EVENTS,
	CUSTOM_FOOTER_PENDING_SYMBOL,
	FOOTER_SLOTS,
	VISIBLE_FOOTER_SLOTS,
	getCustomFooterApi,
	registerFooterItem,
} from "./registry.ts";

export type {
	BuiltInTag,
	CachedSessionStats,
	CustomFooterApi,
	CustomFooterConfig,
	FooterColor,
	FooterContextUsageLike,
	FooterItemConfig,
	FooterItemRegistration,
	FooterItemRenderer,
	FooterItemUpdate,
	FooterModelLike,
	FooterPlace,
	FooterRenderContext,
	FooterRowConfig,
	FooterSlot,
	FooterThemeLike,
	ResolvedFooterItem,
	SessionUsageTotals,
	SlotItemConfig,
	StatusRouteConfig,
	VisibleFooterSlot,
} from "./types.ts";
