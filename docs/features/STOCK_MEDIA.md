# Stock Media

The [`@framers/agentos-ext-stock-media`](https://github.com/framerslab/agentos-extensions/tree/master/registry/curated/media/stock-media) extension pack gives an agent licensed stock photos and video clips. Every result carries the credit to show, its licence, and schema.org fields for the page that shows it.

You name the stock media API it searches. The pack comes with no address and no key, and it never calls a photo library itself.

| Tool | Does |
|---|---|
| `stock_search` | Finds photos or clips by words, with filters for orientation, size, length and source |
| `stock_item` | Reads one item again by its source, kind and id |

## Setup

```bash
npm install @framers/agentos @framers/agentos-ext-stock-media
```

```bash
export STOCK_API_URL=https://stock.example.com/v1
export STOCK_API_KEY=your-key
```

`STOCK_API_URL` has no default. Without both settings the tools load and answer that they are not configured. The key goes from your server to that address alone: keep it out of a browser. The pack's README lists [the two routes the API has to answer](https://github.com/framerslab/agentos-extensions/tree/master/registry/curated/media/stock-media#the-api-it-calls).

```typescript
import { ExtensionManager } from '@framers/agentos';

const extensions = new ExtensionManager({
  manifest: { packs: [{ package: '@framers/agentos-ext-stock-media' }] },
});
await extensions.loadManifest();
```

The pack also reads the address and key from the `apiUrl` and `apiKey` options of its manifest entry, and from the manager's secrets `stock.apiUrl` and `stock.apiKey`.

## Results

A successful call is `{ success: true, output }`. This is the `output` of `stock_search` for `{ "query": "rain" }`:

```jsonc
{
  "query": "rain",
  "kind": "photo",
  "page": 1,
  "complete": true,
  "items": [{
    "id": "101",
    "source": "pexels",
    "kind": "photo",
    "title": "Rain on a city street",
    "page": "https://www.pexels.com/photo/rain-101/",
    "maker": { "name": "Ana Example" },
    "sizes": [{ "url": "https://images.pexels.com/photos/101/full.jpeg", "width": 4000, "height": 2252, "mime": "image/jpeg" }],
    "credit": { "text": "Photo by Ana Example on Pexels", "url": "https://www.pexels.com/photo/rain-101/" },
    "licence": { "id": "pexels-license", "name": "Pexels License", "url": "https://www.pexels.com/license/" },
    "seo": { "alt": "Rain on a city street", "jsonLd": { "@type": "ImageObject", "…": "…" } }
  }],
  "notices": [{ "source": "pexels", "text": "Photos and videos provided by Pexels", "url": "https://www.pexels.com" }],
  "sources": [{ "id": "pexels", "state": "fresh" }]
}
```

`complete` is true when every source answered and every row could be read. A `note` says in words what to know of a list that is empty, partial or shorter than the API's answer.

A failed search is `{ success: false, error, details }` and never an empty list. When the API names sources that failed, the error names each with its reason, such as `limited`, `budget` or `timeout`. Otherwise, such as when the API gave no answer or refused the key, the error says what happened and names no source. `details.retryAt`, when there is one, says when to ask again. An unexpected error has no `details`.

Until that time the pack answers with the same failure and sends nothing. The wait covers that one question when its sources could not answer, and every read with the key after too many requests, a refused key or no answer at all. The pack never asks a photo library directly instead.

## Credits and licences

- Show `credit.text`, linked to `credit.url`, where the item's `use.creditWhere` puts it: beside the item for `beside`, and in the credits of the programme that uses it for `programme`. With neither, show it beside the item, or inside a video in the written credits. Never put a credit on the picture of a video, and skip an item whose credit cannot go where it asks.
- Show a file whose `use.hotlinkOnly` is true from its `url`, and never from a copy.
- Show the `notices` beside the results, and beside an item `stock_item` read. A source can ask for its name and a link wherever its results are shown.
- Keep anything else `credit` holds, such as disclaimers, and follow `use` when the item has one: whether the licence asks for the credit, where it goes, and whether the file may only be shown from its own address.
- The `licence` names the terms and links to them. Read them before you use an item in an advertisement or on a product.

Items that may only be shown from a saved copy are left out, and the `note` counts them.

## Image licence markup

Google reads a picture's licence and credit from [image metadata on the page](https://developers.google.com/search/docs/appearance/structured-data/image-license-metadata): `contentUrl` with `license`, `acquireLicensePage`, `creditText`, `creator` and `copyrightNotice`. A photo's `seo.jsonLd` holds those fields as an `ImageObject`, with `copyrightNotice` when the source gives one. `seo.alt` is the alternative text. A clip's `seo.jsonLd` is a schema.org `VideoObject` with the same fields, which Google's page does not cover.

Google matches the markup to the picture by `contentUrl`, so write the address of the file the page shows. Write it on every page the picture appears on.

Every item has at least one file in `sizes`, smallest first.

```typescript
const shown = item.sizes.find(size => (size.width ?? 0) >= 1200) ?? item.sizes[item.sizes.length - 1];
const jsonLd = JSON.stringify({ ...item.seo.jsonLd, contentUrl: shown.url }).replace(/</g, '\\u003c');
// <img src="…" alt="…"> with shown.url and item.seo.alt, escaped by the page's template
// <script type="application/ld+json">${jsonLd}</script>
```

A title can hold any characters. The `replace` keeps one from ending the script element.

## In `image_search`

[`@framers/agentos-ext-image-search`](https://github.com/framerslab/agentos-extensions/tree/master/registry/curated/media/image-search) searches Pexels, Unsplash and Pixabay with your own keys. From version 1.1.4, with both stock settings there it searches through the stock API instead, whichever provider a call names, and its images carry the same credit, licence and `seo` fields, with `use` when the API names it. It leaves out a photo whose credit goes in the credits of a programme, since its images are shown with their attribution beside them.

## Related documentation

- [Image Generation](./IMAGE_GENERATION.md): make a picture from words
- [Image Editing](./IMAGE_EDITING.md): change a picture you may edit
- [Tool Calling and Loading](../extensions/TOOL_CALLING_AND_LOADING.md): how a pack's tools load
