# TODO

Vad som saknas i musikeditorn. Klara punkter ligger inte kvar här — de
flyttas till [`DONE.md`](DONE.md), som är arbetsjournalen med mätningar,
uteslutna hypoteser och varför lösningarna ser ut som de gör.

Ordnat efter hur troligt det är att någon faktiskt saknar det, inte efter
hur roligt det vore att bygga.

## Framskjutet (medvetet, inte glömt)

- [ ] **Sampling** — uppspelning av egna ljudfiler och granular syntes
  (`decodeAudioData()` + `AudioBufferSourceNode` med `.loop`/`.playbackRate`;
  granular byggs av många korta, överlappande korn schemalagda via upprepade
  `start()`-anrop, eller en egen `AudioWorkletProcessor`).
  **Designfrågan som måste avgöras först:** ett sample måste lagras
  *någonstans*. Base64 i låt-JSON:en gör filerna enorma (en sekund stereo
  ≈ 350 kB som text) och bryter mot "inga ljudfiler"; alternativet är att
  samplet bara lever i webbläsaren (IndexedDB) och att en delad låtfil
  refererar till det utan att bära det — då låter samma låt olika hos olika
  personer. Lutar åt base64 med hård längdgräns (~2 s mono, nedsamplat), så
  att en låt fortfarande är *en* fil.
- [ ] **Molnsynk och live-redigering** (flera personer i samma låt samtidigt).
  Kräver en server, vilket appen i dag inte har och inte kan få utan att
  bryta grundregeln om noll beroenden och statisk drift på GitHub Pages.
  I dag ligger sparade låtar bara i `localStorage` i webbläsaren, utan
  delning eller synk mellan enheter; Save file / Load file är hela svaret på
  "flytta en låt någon annanstans". Det som *går* utan server är
  delningslänkar: hela låten komprimerad i ett URL-fragment, så en låt kan
  skickas vidare utan att laddas upp någonstans.

- [ ] **Alternativa tagningar per spår.** Ett spår får flera stämmor, en aktiv
  — "spela in en till version av refrängen utan att förlora den här".
  Den återstående punkten ur omgången kreativa genvägar (tonart, skala,
  diatoniska ackord, ackordföljder, spårduplicering, transponering,
  överdubbning och dynamik är byggda — se `DONE.md`), och den enda som kräver
  en **ny dimension i datamodellen**: allt annat där var en tabellrad eller en
  ny läsning av något som redan fanns. Det slår igenom i låtformatet, i
  `SPARSE_TRACK_MAPS`, i undo-ögonblicksbilden och i exporten.
  Uppskjuten på beslut, inte på oklarhet: undo täcker det mesta av "prova
  något" i dag, och duplicera spår täcker resten — vill man ha två versioner
  kan man ha två spår och stänga av det ena. Tas upp igen när det visar sig
  att den saknas i praktiken snarare än i teorin.

## Småsaker

- [ ] **Endast engelskt UI** (`<html lang="en">`) — ingen lokalisering.
