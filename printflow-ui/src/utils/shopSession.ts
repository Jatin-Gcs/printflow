export function getOrCreateShopId(): string {
  const params = new URLSearchParams(window.location.search);
  const urlShop = params.get('shop')?.trim();

  if (urlShop && /^[a-zA-Z0-9_-]{3,32}$/.test(urlShop)) {
    localStorage.setItem('printflow_shop_id', urlShop);
    return urlShop;
  }

  let shopId = localStorage.getItem('printflow_shop_id');
  if (!shopId) {
    const randomSuffix = Math.random().toString(36).substring(2, 8);
    shopId = `shop_${randomSuffix}`;
    localStorage.setItem('printflow_shop_id', shopId);
  }
  return shopId;
}

export function resetShopWorkspace(): void {
  localStorage.removeItem('printflow_shop_id');
}