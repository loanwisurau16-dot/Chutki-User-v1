import React, { useState } from 'react';
import type { MenuItem } from '../types/bazar';
import { formatDistanceKmLabel, getProductStockInfo } from '../utils/bazarLogic';

interface ProductCardProps {
  item: MenuItem;
  qtyInCart: number;
  isFavorite: boolean;
  isStoreOpen?: boolean;
  showStockBadge?: boolean;
  enforceStockLimits?: boolean;
  onToggleFavorite: (storeId: string, itemId: string, e: React.MouseEvent) => void;
  onOpenDetail: (storeId: string, itemId: string) => void;
  onUpdateCart: (itemId: string, storeId: string, change: number, e: React.MouseEvent) => void;
}

export const ProductCard: React.FC<ProductCardProps> = ({
  item,
  qtyInCart,
  isFavorite,
  isStoreOpen = true,
  showStockBadge = true,
  enforceStockLimits = true,
  onToggleFavorite,
  onOpenDetail,
  onUpdateCart,
}) => {
  // Keep image failure tied to the exact URL. A failed old URL must not hide a
  // newly supplied URL after catalog/bootstrap data refreshes.
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);
  const imageUrl = String(item.imageUrl || '').trim();
  const imageFailed = !imageUrl || failedImageUrl === imageUrl;
  // Hide legacy oversized/free-text descriptions. Store saves are capped at 240 chars.
  const productDescription = String(item.description || '').trim();
  const displayDescription = productDescription.length <= 240 ? productDescription : '';

  const mrp = Number(item.mrp || 0);
  const price = Number(item.price || 0);
  const discPct =
    mrp > price ? Math.round(((mrp - price) / mrp) * 100) : Number(item.discountPercent || 0);
  const showSale = Boolean(item.isOnSale || discPct > 0);
  const stock = getProductStockInfo(item);
  const blockOutOfStock =
    item.available === false || (enforceStockLimits && stock.isOutOfStock);
  const atMaxStock =
    enforceStockLimits && stock.count !== null && qtyInCart >= stock.count;

  return (
    <div className={`qc-product-card ${blockOutOfStock ? 'is-out-of-stock' : ''}`} role="listitem">
      {showSale ? (
        <div className="qc-sale-badge">
          {item.saleBadgeText
            ? item.saleBadgeText
            : discPct > 0
              ? `${discPct}% OFF`
              : '🔥 SALE'}
        </div>
      ) : (
        <div className="qc-timer-badge">
          <i className="fa-solid fa-bolt" /> 15 MINS
        </div>
      )}

      <button
        type="button"
        className="qc-fav-btn"
        aria-label={isFavorite ? `Remove ${item.name} from favorites` : `Add ${item.name} to favorites`}
        onClick={(e) => onToggleFavorite(item.storeId, item.itemId, e)}
        title="Favorite"
      >
        {isFavorite ? '❤️' : '🤍'}
      </button>

      <div className="qc-img-wrap" onClick={() => onOpenDetail(item.storeId, item.itemId)}>
        {imageFailed ? (
          <div
            className="qc-img-fallback"
            role="img"
            aria-label={`Image unavailable for ${item.name}`}
            data-testid={`product-image-fallback-${item.itemId}`}
            style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#94a3b8',
              background: '#f8fafc',
              borderRadius: 8,
              fontSize: '1.8rem',
            }}
          >
            🛍️
          </div>
        ) : (
          <img
            src={imageUrl}
            className="qc-img"
            loading="lazy"
            onLoad={() => setFailedImageUrl(null)}
            onError={() => setFailedImageUrl(imageUrl)}
            alt={item.name}
            data-testid={`product-image-${item.itemId}`}
          />
        )}
      </div>

      <div
        className="qc-product-info"
        onClick={() => onOpenDetail(item.storeId, item.itemId)}
        style={{ cursor: 'pointer' }}
      >
        <span className="qc-store-tag">🏪 {item.storeName || 'Store'}</span>
        <div className="qc-meta-badges">
          {typeof item.distanceKm === 'number' && Number.isFinite(item.distanceKm) && (
            <span
              className={`qc-dist-pill ${item.isWithinNearbyRadius ? 'nearby' : ''}`}
              data-testid={`product-distance-${item.itemId}`}
            >
              📍 {formatDistanceKmLabel(item.distanceKm)}
            </span>
          )}
          {showStockBadge && stock.count !== null && (
            <span
              className={`qc-stock-pill ${
                stock.isOutOfStock ? 'out' : stock.isLowStock ? 'low' : 'ok'
              }`}
              data-testid={`product-stock-${item.itemId}`}
            >
              {stock.label}
            </span>
          )}
        </div>
        <div className="qc-name">{item.name}</div>
        <div className="qc-unit">{displayDescription || 'Fresh Stock'}</div>
      </div>

      <div className="qc-footer">
        <div>
          <span className="qc-price">₹{price.toFixed(0)}</span>
          {mrp > price && <span className="qc-mrp">₹{mrp.toFixed(0)}</span>}
        </div>
        <div>
          {!isStoreOpen ? (
            <button type="button" className="qc-add-btn" disabled>
              CLOSED
            </button>
          ) : blockOutOfStock ? (
            <button type="button" className="qc-add-btn" disabled>
              OUT
            </button>
          ) : qtyInCart > 0 ? (
            <div className="qc-counter" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                aria-label={`Decrease quantity of ${item.name}`}
                className="qc-counter-btn"
                onClick={(e) => onUpdateCart(item.itemId, item.storeId, -1, e)}
              >
                -
              </button>
              <span className="qc-counter-val">{qtyInCart}</span>
              <button
                type="button"
                aria-label={`Increase quantity of ${item.name}`}
                className="qc-counter-btn"
                disabled={atMaxStock}
                title={atMaxStock ? `Max ${stock.count} in stock` : 'Add one more'}
                onClick={(e) => onUpdateCart(item.itemId, item.storeId, 1, e)}
              >
                +
              </button>
            </div>
          ) : (
            <button
              type="button"
              aria-label={`Add ${item.name} to basket`}
              className="qc-add-btn"
              onClick={(e) => onUpdateCart(item.itemId, item.storeId, 1, e)}
            >
              ADD
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
