/**
 * Customer Discount Price Display
 * Müşteri giriş yaptığında tüm fiyatları indirimli gösterir
 */
(function() {
  'use strict';

  const CONFIG = {
    apiUrl: '/apps/discount-manager/api/customer-discount',
    cacheDuration: 5 * 60 * 1000,
    processedAttr: 'data-cdp-processed',
    // İşlenen elementin bizim yazdığımız çıktısı burada saklanır.
    // Tema (örn. varyant değişiminde) içeriği yeniden yazarsa eşleşme bozulur
    // ve elementi tekrar işleriz.
    outputAttr: 'data-cdp-output'
  };

  // Fiyat elementlerinin tek kaynağı - hem ilk yükleme hem observer bunu kullanır
  const PRICE_SELECTORS = [
    '.price-item--regular',
    '.price-item--sale',
    '.big-price',
    '.price-wrapper',
    '.money'
  ];

  // Sadece en içteki fiyat elementleri döner: .price-wrapper içinde .big-price varsa
  // dış kapsayıcı atlanır. Aksi halde compare-at varken kapsayıcının metni
  // "-2% korting €370,00 €364,00" olur ve indirim etiketi fiyat diye okunur
  // (STAPELBED90200TUV'de giriş yapmış müşteriye €1,28 gösteriliyordu).
  //
  // Üstü çizili compare-at fiyatı da atlanır: temanın price.liquid'inde
  // `<s class="price-item price-item--regular">€370,00</s>` var ve selector'e uyuyor.
  // İşlenirse kartta "€236,80 €370,00 (2% korting)" diye ikinci bir indirimli satır
  // çıkıyor ve satış fiyatıyla üst üste biniyordu.
  const COMPARE_AT_PARTS = 's, del, strike, .price__compare';
  function getPriceElements() {
    const selector = PRICE_SELECTORS.join(', ');
    return Array.from(document.querySelectorAll(selector))
      .filter(el => !el.querySelector(selector))
      .filter(el => !el.closest(COMPARE_AT_PARTS));
  }

  // characterData da izleniyor: bazı temalar varyant değişiminde elementi
  // değiştirmeden sadece içindeki text node'u günceller.
  const OBSERVER_OPTIONS = {
    childList: true,
    subtree: true,
    characterData: true
  };

  let customerDiscount = null;
  let lastFetch = 0;

  // Hata ayıklama: konsolda `window.CDP_DEBUG = false` ile kapatılabilir,
  // ?cdp_debug=0 query parametresi ile de bastırılır.
  const DEBUG = new URLSearchParams(location.search).get('cdp_debug') !== '0';
  window.CDP_DEBUG = DEBUG;

  function log(...args) {
    if (window.CDP_DEBUG) console.log('[CDP]', ...args);
  }

  function logError(...args) {
    if (window.CDP_DEBUG) console.error('[CDP]', ...args);
  }

  async function fetchCustomerDiscount() {
    const now = Date.now();
    if (customerDiscount !== null && (now - lastFetch) < CONFIG.cacheDuration) {
      log('Cache\'den döndürülüyor:', customerDiscount);
      return customerDiscount;
    }

    log('API isteği gönderiliyor:', CONFIG.apiUrl);

    try {
      const response = await fetch(CONFIG.apiUrl, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { 'Accept': 'application/json' }
      });

      log('API yanıtı - status:', response.status, response.statusText);

      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const data = await response.json();
      log('API yanıtı - data:', data);

      customerDiscount = data;
      lastFetch = now;
      return data;
    } catch (error) {
      logError('İndirim bilgisi alınamadı:', error);
      return { discountPercentage: 0 };
    }
  }

  // Fiyat okunurken yok sayılacak alt elementler: üstü çizili compare-at fiyatı
  // ("-2% korting €370,00" satırı) ve KDV dahil fiyat. Bunlar okunursa yanlış
  // taban fiyattan indirim hesaplanır.
  const IGNORED_PRICE_PARTS = [
    's', 'del', 'strike',
    '[style*="line-through"]',
    '[class*="compare"]',
    '.incl-btw-price'
  ].join(', ');

  function extractPrice(element) {
    const clone = element.cloneNode(true);
    clone.querySelectorAll(IGNORED_PRICE_PARTS).forEach(n => n.remove());
    return extractPriceFromText(clone.textContent.trim());
  }

  function extractPriceFromText(text) {
    if (!text) return null;
    // Metinde birden fazla fiyat olabilir (örn. "€190,00 (€229,90 incl. btw)" veya
    // bizim yazdığımız "yeni fiyat + üstü çizili eski fiyat"). İlkini alıyoruz.
    // Yüzde ifadeleri ("-2% korting" indirim etiketi) fiyat sanılmasın diye önce atılır;
    // ardından "€" ile başlayan ilk tutar tercih edilir.
    const compact = text.replace(/\s/g, '').replace(/[-−]?\d+(?:[.,]\d+)?%/g, '');
    const amount = /\d{1,3}(?:\.\d{3})*,\d{2}|\d+(?:[.,]\d+)?/;
    const euroMatch = compact.match(new RegExp('€(' + amount.source + ')'));
    const match = euroMatch ? [euroMatch[1]] : compact.match(amount);
    if (!match) return null;
    const cleaned = match[0].replace(/\./g, '').replace(',', '.');
    const value = parseFloat(cleaned);
    return (!isNaN(value) && value > 0) ? value : null;
  }

  function formatEuroPrice(value) {
    const fixed = value.toFixed(2);
    const parts = fixed.split('.');
    let whole = parts[0];
    if (whole.length > 3) {
      whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    }
    return '€' + whole + ',' + parts[1];
  }

  let _nodiscountHandles = null;
  let _checkedHandles = null;
  let _promoSkus = null;
  function loadPageData() {
    if (_nodiscountHandles !== null) return;
    _nodiscountHandles = [];
    _checkedHandles = [];
    _promoSkus = new Set();
    const dataEl = document.getElementById('customer-discount-data');
    if (!dataEl) return;
    try {
      const data = JSON.parse(dataEl.textContent);
      _nodiscountHandles = data.nodiscountHandles || [];
      _checkedHandles = data.checkedHandles || [];
      (data.promoSkus || []).forEach(sku => {
        const norm = String(sku || '').trim().toUpperCase();
        if (norm) _promoSkus.add(norm);
      });
    } catch (e) {}
  }

  // Liquid'in kontrol edemediği kartlar (sayfa bölümleri, "Gerelateerde producten",
  // featured collection vb. — `collection`/`search` dışındaki her yer) için ürün
  // /products/<handle>.js'ten okunup nodiscount tag'i ve Mega Deal SKU'su kontrol edilir.
  // Sonuç gelene kadar kart işlenmez (bayi fiyatı hiç görünmez), sonra yeniden taranır.
  // Değerler: true = indirim yok, false = indirim uygulanabilir, Promise = bekleniyor.
  const _handleStatus = new Map();

  function isHandleNoDiscount(handle) {
    loadPageData();
    if (_nodiscountHandles.includes(handle)) return true;
    if (_checkedHandles.includes(handle)) return false;
    if (!_handleStatus.has(handle)) {
      const root = (window.Shopify && window.Shopify.routes && window.Shopify.routes.root) || '/';
      const promise = fetch(root + 'products/' + encodeURIComponent(handle) + '.js', {
        headers: { 'Accept': 'application/json' }
      })
        .then(r => {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(product => {
          const tags = (product.tags || []).map(t => String(t).toLowerCase());
          const hasTag = tags.some(t => t.includes('nodiscount'));
          const isMegaDeal = (product.variants || []).some(v => {
            const sku = String(v.sku || '').trim().toUpperCase();
            return sku && _promoSkus.has(sku);
          });
          const noDiscount = hasTag || isMegaDeal;
          log('Kart kontrolü:', handle, '| nodiscount:', noDiscount);
          return noDiscount;
        })
        .catch(err => {
          // Kontrol edilemeyen kart: yanlışlıkla bayi fiyatı göstermektense atla.
          logError('Ürün kontrol edilemedi, indirim uygulanmayacak:', handle, err);
          return true;
        })
        .then(noDiscount => {
          _handleStatus.set(handle, noDiscount);
          if (!noDiscount) rescanPrices();
          return noDiscount;
        });
      _handleStatus.set(handle, promise);
    }
    return _handleStatus.get(handle);
  }

  // Fiyat elementinin ait olduğu ürünün handle'ı. Önce temanın kart kapsayıcısındaki
  // data-product okunur. Yoksa (örn. header'daki arama dropdown'ı) karttaki
  // /products/<handle> linkinden çıkarılır. Aksi halde arama sonuçlarında Mega Deal
  // ürünlere de bayi indirimi uygulanıyordu ("Kantinestoel Nina" €15,20 yerine €11,42).
  const PRODUCT_LINK = 'a[href*="/products/"]';
  const CARD_PARTS = 'li, [role="option"], .predictive-search__item, .card-wrapper, .product-card';
  function getCardHandle(element) {
    const wrapper = element.closest('[data-product]');
    if (wrapper && wrapper.getAttribute('data-product')) return wrapper.getAttribute('data-product');
    // Ürün sayfasının kendi fiyatı pageProductHasNoDiscount ile kontrol ediliyor
    if (element.closest('.big-price')) return null;
    let link = element.closest(PRODUCT_LINK);
    if (!link) {
      const card = element.closest(CARD_PARTS);
      link = card && card.querySelector(PRODUCT_LINK);
    }
    if (!link) return null;
    const m = (link.getAttribute('href') || '').match(/\/products\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }

  let _rescanScheduled = false;
  function rescanPrices() {
    if (_rescanScheduled) return;
    _rescanScheduled = true;
    setTimeout(() => {
      _rescanScheduled = false;
      if (customerDiscount && customerDiscount.discountPercentage > 0) {
        getPriceElements().forEach(el => updatePriceElement(el, customerDiscount.discountPercentage));
      }
    }, 0);
  }

  function updatePriceElement(element, discountPercent) {
    if (element.hasAttribute(CONFIG.processedAttr)) {
      // Tema içeriği yeniden yazdıysa (varyant değişimi vb.) damgayı temizleyip
      // yeni fiyatı işleyelim; aksi halde eski indirimli fiyat ekranda kalır.
      if (element.innerHTML === element.getAttribute(CONFIG.outputAttr)) {
        log('Element zaten işlenmiş, atlanıyor:', element);
        return;
      }
      log('İçerik tema tarafından değiştirilmiş, yeniden işleniyor:', element);
      // Kalıntımız (üstü çizili orijinal fiyat) duruyorsa onu kaynak alırız;
      // aksi halde zaten indirimli fiyattan tekrar indirim yapardık.
      const leftover = element.querySelector('s');
      if (leftover) {
        element.textContent = leftover.textContent;
      }
      element.removeAttribute(CONFIG.processedAttr);
      element.removeAttribute(CONFIG.outputAttr);
    }

    // Ürün kartında handle varsa ve nodiscount / Mega Deal ise atla
    {
      const handle = getCardHandle(element);
      if (handle) {
        const status = isHandleNoDiscount(handle);
        if (status === true) {
          log('nodiscount ürün kartı, atlanıyor:', handle);
          return;
        }
        if (status !== false) {
          log('Kart kontrol ediliyor, şimdilik atlanıyor:', handle);
          return;
        }
      }
    }

    const price = extractPrice(element);

    if (!price || price <= 0) {
      log('Geçerli fiyat bulunamadı, atlanıyor. text:', JSON.stringify(element.textContent.trim()), '| parsed:', price);
      return;
    }

    const discountAmount = Math.floor(price * discountPercent) / 100;
    const discountedPrice = price - discountAmount;
    const newPrice = formatEuroPrice(discountedPrice);
    const oldPrice = formatEuroPrice(price);

    log(`Fiyat güncellendi: ${oldPrice} → ${newPrice} (%${discountPercent})`, element);

    element.setAttribute(CONFIG.processedAttr, 'true');

    if (element.classList.contains('big-price') || element.classList.contains('price-wrapper')) {
      element.innerHTML = `<span class="my-custom-big-price" style="color:#02437d;font-weight:bold;font-size:40px">${newPrice}</span> <s style="opacity:0.6;color:#000!important;padding-left:10px;font-size:20px">${oldPrice}</s>`;
    } else {
      element.innerHTML = `<span style="color:#02437d;font-weight:bold">${newPrice}</span> <s style="opacity:0.6;color:#000!important;padding-left:10px">${oldPrice}</s>`;
    }

    // Yazdığımız çıktıyı sakla - tema bunu değiştirirse yeniden işleyeceğiz
    element.setAttribute(CONFIG.outputAttr, element.innerHTML);
  }

  async function updateAllPrices() {
    log('updateAllPrices() başladı');

    // Sayfadaki ürünün nodiscount tag'i varsa fiyat güncelleme
    const dataEl = document.getElementById('customer-discount-data');
    if (dataEl) {
      try {
        const pageData = JSON.parse(dataEl.textContent);
        if (pageData.pageProductHasNoDiscount) {
          log('Bu ürün nodiscount tag\'ine sahip, fiyat güncellenmeyecek.');
          return;
        }
      } catch (e) {}
    }

    const discount = await fetchCustomerDiscount();

    if (!discount || discount.discountPercentage <= 0) {
      log('İndirim yok veya müşteri giriş yapmamış. discountPercentage:', discount?.discountPercentage);
      return;
    }

    log('İndirim uygulanıyor:', discount.discountPercentage + '%');

    // :not([data-cdp-processed]) filtresi kullanmıyoruz - updatePriceElement zaten
    // işlenmiş elementleri eleyip, tema tarafından değiştirilenleri yeniden işliyor.
    const priceElements = getPriceElements();
    log('Bulunan fiyat elementleri:', priceElements.length, 'adet');

    priceElements.forEach(el => updatePriceElement(el, discount.discountPercentage));

    log('updateAllPrices() tamamlandı. Güncellenen:', document.querySelectorAll('[data-cdp-processed]').length, 'element');
  }

  function isPageProductNoDiscount() {
    const dataEl = document.getElementById('customer-discount-data');
    if (!dataEl) return false;
    try {
      return JSON.parse(dataEl.textContent).pageProductHasNoDiscount === true;
    } catch (e) {
      return false;
    }
  }

  function observeDOMChanges() {
    let scheduled = false;

    const observer = new MutationObserver(() => {
      if (scheduled) return;
      if (isPageProductNoDiscount()) return;
      if (!(customerDiscount?.discountPercentage > 0)) return;

      // Kendi DOM yazımlarımız observer'ı yeniden tetikler. Bir microtask'a
      // toplayıp, yazarken observer'ı durdurarak döngüyü kırıyoruz.
      scheduled = true;
      Promise.resolve().then(() => {
        scheduled = false;
        observer.disconnect();
        try {
          const elements = getPriceElements();
          elements.forEach(el => updatePriceElement(el, customerDiscount.discountPercentage));
        } finally {
          observer.observe(document.body, OBSERVER_OPTIONS);
        }
      });
    });

    observer.observe(document.body, OBSERVER_OPTIONS);
    log('MutationObserver başlatıldı');
  }

  function addStyles() {
    const style = document.createElement('style');
    style.textContent = `
      [data-cdp-processed] {
        display: inline-flex !important;
        align-items: center;
        /* wrap olursa dar kartlarda (yanında "incl. btw" olan indirimli ürün)
           yeni fiyat ile üstü çizili fiyat alt alta kayıp üst üste biniyor */
        flex-wrap: nowrap;
        white-space: nowrap;
      }
    `;
    document.head.appendChild(style);
  }

  function init() {
    log('Customer Discount Price Display başlatılıyor... readyState:', document.readyState);

    // Teşhis: block render edilmediyse müşteri verisi hiç basılmaz ve
    // API "müşteri giriş yapmamış" döner. En sık karşılaşılan kurulum hatası bu.
    const dataEl = document.getElementById('customer-discount-data');
    if (!dataEl) {
      log('UYARI: #customer-discount-data bulunamadı. Theme Editor\'da "Customer Discount Prices" bloğu eklenmemiş olabilir, ya da müşteri giriş yapmamış.');
    } else {
      log('Müşteri verisi bulundu:', dataEl.textContent.trim());
    }
    log('Sayfadaki fiyat elementleri:',
      document.querySelectorAll(PRICE_SELECTORS.join(', ')).length, 'adet');

    _nodiscountHandles = null; // sayfa yüklendiğinde cache'i sıfırla
    _handleStatus.clear();
    addStyles();
    updateAllPrices();
    observeDOMChanges();
  }

  log('script yüklendi');

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
