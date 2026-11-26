/**
 * Public SDK exports for plugins integrating with pi-custom-footer.
 */

export {
	BUILT_IN_TAGS,
	CUSTOM_FOOTER_API_SYMBOL,
	CUSTOM_FOOTER_EVENTS,
	CUSTOM_FOOTER_PENDING_SYMBOL,
	getCustomFooterApi,
	registerFooterItem,
} from "./registry.ts";

export type {
	BuiltInFooterFlags,
	BuiltInTag,
	CachedSessionStats,
	CustomFooterApi,
	CustomFooterConfig,
	FooterColor,
	FooterContextUsageLike,
	FooterItemRegistration,
	FooterItemRenderer,
	FooterItemUpdate,
	FooterModelLike,
	FooterRenderContext,
	FooterSlot,
	FooterThemeLike,
	ResolvedFooterItem,
	SessionUsageTotals,
	StatusRouteConfig,
} from "./types.ts";
