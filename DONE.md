# DONE

Vad som *är* byggt, och — viktigare — varför det ser ut som det gör.

Det här är avlastningen från `TODO.md`: när en punkt blir klar flyttas den
hit istället för att ligga kvar som en `[x]` i en lista över vad som
återstår. `TODO.md` handlar om vad som saknas; det här dokumentet är
arbetsjournalen.

Posterna är inte en changelog. De är korta men fylliga med avsikt: de bär
**mätningarna** (nivåer i dB, nodräkningar, sampeljämförelser), **vad som
uteslöts och hur**, och **varför en lösning ser ut som den gör snarare än
som det uppenbara alternativet**. Flera av dem dokumenterar också misstag
— påståenden jag skrev innan jag hade beviset — eftersom det är den delen
som är dyrast att upptäcka två gånger. `DESIGN.md` beskriver hur appen
fungerar i dag; det här beskriver hur den kom dit.

Ordningen är den `TODO.md` hade, inte kronologisk.

---

## Fyra uppspelningsfel ur en kodgranskning (2026-12-22)

- [x] **Unmute under uppspelning var tyst till nästa chunk.** `playOnce()`
  hoppade över mutade spår när chunken lades ut, så det fanns inget att släppa
  fram: RMS 0 efter unmute mot 0,36 för ett spår som aldrig varit mutat.
  Alternativet var att schemalägga om som `setTempo()`, men det klipper
  klingande toner på alla spår. Nu läggs mutade spår ut live och kanalens gain
  tystar dem. Priset är noder för spår som inte hörs; exporten hoppar
  fortfarande över dem.
- [x] **Ett automationssteg på en chunkgräns blev en fade.** Två punkter på
  samma kolumn är ett steg, och `automationValueAt()` svarar med värdet *före*.
  Rätt för rampen fram till chunkens slut, fel för nästa chunks start.
  Exporten är en enda chunk och lät därför rätt.
- [x] **576 kolumner är inte hela takter i 7/8 eller 5/4.** Låten klämdes till
  576, och `shiftTime()` flyttar bara hela takter, så Length −/+ gjorde
  ingenting. `maxCols()` rundar taket *uppåt* (581 i 7/8, 580 i 5/4); nedåt
  hade lagt de sista noterna utanför låten.
- [x] **Inspelningen började före inräkningens etta.** Klicken låg på
  ljudklockan 100 ms fram, starten 50 ms efter att en `setTimeout` löst ut:
  39–41 ms för tidigt i tre mätningar. Ettan räknas nu från första klicket.

## Resten av kodgranskningen (2026-12-22)

- [x] **Portamento över en chunkgräns var två röster live, en i exporten.**
  Parningen gjordes per chunk. Nu paras hela sträckan som spelas och chunken
  lägger bara ut sina egna noter. Sträckan börjar om vid Play, seek och varje
  varv i loopen: då har ingen not glidit in i målet, så det måste låta självt.
- [x] **Ångrat tempo under uppspelning flyttade spelhuvudet** (tio kolumner i
  testet): ångra satte `state.tempo` direkt. Går nu genom `setTempo()`, som
  även håller Delay-sändens tid; den sattes tidigare bara när grafen byggdes.
- [x] **Bend följde med vid Transpose men inte vid piltangent eller drag.**
  Regeln låg inline på ett av fyra ställen. `setNoteMidi()` är nu det enda.
  Draget räknar från värdet före gesten, annars samlas avrundningen.
- [x] **MIDI-import** lade noter efter takt 72 utanför låten och slängde
  trummor i en låt utan trumspår, båda utan ett ord. Taket höjdes inte: det
  finns för renderingstiden.
- [x] **Laddaren litade på noterna.** Saknad `freq` blev NaN och volym-
  automation på 1000 gick rakt ut. Okända trumslag blir hihat i stället för att
  tas bort, eftersom de redan lät så.
- [x] **Service workern raderade alla cachar på origin**, och GitHub Pages
  delar origin mellan ett kontos projekt. Filtrerar nu på prefixet.
- [x] **Export code** tappade pan per not och slag; `null` som låtfil kastade i
  stället för att avvisas.

## DESIGN.md i kapp med koden (2026-12-21)

- [x] **DESIGN.md hade halkat efter.** Låtformatet beskrevs som `version: 2`
  med platta notlistor, fast koden skriver `version: 3` med klipp sedan
  klippmodellen kom; själva klippmodellen fanns inte beskriven alls. Arrange,
  Variation, de följande stämmorna i Chords-dialogen, euklidiska lager, Tap
  tempo, Save/osparat-läget/återställningslistan, Drum pads, Formant och
  Env-panelens Sync-, Harmonics- och Arpeggio-grupper saknades helt. Menyn,
  undo-ögonblicksbilden (saknade `timeSig`, `markers` och storlekstaket),
  autosave-beskrivningen ("write-only") och filkartan ("All 67 steps", ingen
  `help.html`) var inaktuella. Allt är uppdaterat och varje namn och
  UI-text kontrollerat mot koden.
- **`cdp.js` finns för att verktygen hade glidit isär.** Samma ~120 rader
  var handkopierade i två verktyg, och `shots.js` saknade listan med
  hårdkodade installationssökvägar som `verify.js` hade — så på en dator där
  Chrome inte ligger på `PATH` (det vanliga, eftersom installeraren skriver
  en App Paths-nyckel) hittade `shots.js` ingen webbläsare alls. En tredje
  kopia var på väg när koden bröts ut. Stod tidigare i DESIGN.md:s filkarta.

---

## CLAUDE.md bantad (2026-12-21)

- [x] **CLAUDE.md gick från 78 kB till drygt 9 kB.** Den läses in i varje
  session och hade vuxit till några jätterader (den längsta 17 000 tecken)
  fulla av mätningar och historik — precis det som enligt projektets egen
  regel hör hemma här. Kvar finns kommandon, filkarta, de bindande reglerna
  och leveranskonventionerna; resten hänvisar till `DESIGN.md` och hit.
  Inaktuella tal ströks i stället för att rättas ("~3800 lines" mot 15 108,
  "All 67 steps" mot 175, fyra exempellåtar mot 21). Den gamla texten
  finns i git-historiken. Det mesta fanns redan här eller i `DESIGN.md`;
  det som inte gjorde det står nedan.
- **Inbyggda instrument är inställningar, inte kod.** `BUILTIN_PRESETS` är
  rader i exakt samma form som ett sparat preset, så att ladda ett går via
  `applyPresetToTrack()` och att spara över det ger ett vanligt
  användarpreset. Motorn hade redan FM, filter med eget envelope och ADSR
  per not: ett elpiano är hög FM-kvot med lågt djup, alltså en tabellrad.
  En akustisk flygel saknas med avsikt — den kräver samplingar, och då
  slutar en låts `.json` vara självbärande (se `TODO.md`, Sampling).
- **FX-chippen bär inga rattar.** När chippen hade en popover per effekt
  mättes en rad med sju effekter till 152 px över sex rader och headern
  till 260×371, så två spår fyllde hela DAW-ytan. Bokstav+ikon-chip är
  44 px, raden 46 px och headern 265 px; kontrollerna flyttade till
  inspektorkolumnen.
- **Varje kit har en egen glyf** (`kitRetro`/`kitEighties`/`kitAcoustic`
  via `kitGlyphOf()`), som ritar formen på en träffs avklingning: en smal
  spik, en svans avskuren av en vägg, en lång jämn avtoning. Utan dem gick
  de tre kiten bara att skilja åt genom att läsa namnen.
- **Move tappade dolt material** utanför sektionen. `moveSpan()` lyfter nu
  ut allt dolt material i varje klipp vars fönster ligger utanför sektionen
  (`liftHiddenOutside()`/`restoreLifted()`, klippet återfunnet via
  symbolnyckeln `MOVE_KEEP`) och lägger tillbaka det på samma avstånd från
  klippets kant. Att bara lyfta det som låg inuti sektionen staplade det på
  kolumner som snittet just hade stängt.

---

## WAV-exportens kvarvarande avvikelse: webbläsarens summering (2026-12-21)

- [x] **Orsaken är Chromium, inte appen.** Två renderingar i samma
  sidladdning skiljer sig eftersom en nod med tre eller fler ingångar
  adderar dem i en ordning som inte är stabil mellan renderingar, och
  flyttalsaddition är inte associativ. Isolerat i ett tomt
  `OfflineAudioContext` (ingen app-kod): N oscillatorer → en `GainNode`,
  sex renderingar, jämförda mot den första:
  2 ingångar 0/5 olika; 3 ingångar 5/5, max 3·10⁻⁸; 8 ingångar 5/5,
  max 3,6·10⁻⁷; 32 ingångar 5/5, max 7,6·10⁻⁶. Två ingångar kommuterar
  exakt (a+b = b+a), vilket är varför det gamla testet med "två enkla
  toner i ett tomt projekt" var bitidentiskt och fick renderingen att se
  reproducerbar ut i sig.
- **De fyra återstående misstänkta mättes först, och ingen av dem är
  orsaken** (`cinematic`, första 64 kolumnerna, två renderingar per
  variant): baslinje olika från 12 ms, max −137 dBFS — storleken på en
  sista-bit-avrundning. Utan per-not-echo/chorus/crush, utan
  sidechain-duckning, utan automation: fortfarande olika från 12 ms
  (max −97, −95,5 resp. −89,6 dBFS — det varierar mellan körningar, så
  siffrorna jämförs inte sinsemellan). Bara tonala spår: olika från 5,2 s.
  Bara trummor: bitidentiskt i den körningen. Hela låten (128 s): 120 av
  128 sekunder olika, max −76,8 dBFS; filter och återkopplingar förstärker
  avrundningsskillnaden men inte till något hörbart.
- **Ingen åtgärd i appen.** Att tvinga varje summeringspunkt till
  tvåingångsträd skulle röra hela grafen för en skillnad som ligger ~77 dB
  under fullskala. Följden att känna till: en WAV-export är inte
  bitreproducerbar, så jämför aldrig två exporter med en hash. Jämför
  inom en tolerans.

---

## MIDI-learn för trumpaddar (2026-12-21, 1.7.0)

- [x] **En omappad trumnot säger ifrån.** `handleMidiMessage()` släppte
  tyst en not som inte fanns i `GM_DRUM_REVERSE`, så en pad som inte kom
  fram gick inte att skilja från en som inte kändes igen. Nu går den genom
  `showSaveToast()` — synlig toast *och* `announce()` — med notnumret, som
  är precis det man behöver för att mappa den. Fortfarande släppt, inte
  vikt till närmaste ljud: det skulle lägga träffar som aldrig spelades.
- [x] **Mappning per webbläsare.** `drumForMidiNote()` slår upp
  `music-studio-drum-pads` (`localStorage`, `{not: ljud}`) före
  `GM_DRUM_REVERSE`. Editor-inställning, inte låtdata: den beskriver
  klaviaturen på skrivbordet, inte låten. MIDI-filimporten läser
  fortfarande bara `GM_DRUM_REVERSE` — en fils noter skrevs för General
  MIDI, inte för någons paddar. Värden valideras vid inläsning (heltal
  0–127, ett `RHYTHM_ROWS`-ljud).
- [x] **Drum pads-panelen** är en icke-modal `tool-panel`, eftersom man
  slår på paddar medan den är öppen. Learn sätter `drumPadLearning`; nästa
  note-on fångas *före* arm-kontrollen i `handleMidiMessage()`, så det
  går att lära utan ett armat spår, och den träffen spelas upp men spelas
  inte in. Raderna uppdateras på plats i stället för att byggas om, så
  fokus stannar på Learn-knappen när `render()` kör `refreshToolPanels()`.
  `verify.js` MIDI-steg täcker meddelandet, inlärningen och återställningen;
  det nya påståendet föll mot den gamla koden innan det godtogs.

---

## CI, lagringsnycklar och ångra-minne (2026-12-19, PR #183–#185)

- [x] **`verify.js` körs i CI.** `.github/workflows/verify.yml` kör hela
  sviten på push till `main`, på varje PR och manuellt (`workflow_dispatch`),
  på `ubuntu-latest` med förinstallerad Chrome och Node 22. `CHROME_PATH`
  tas från PATH så att `cdp.js` upptäckt fungerar oförändrad. Ungefär sex
  minuter i CI mot tjugo lokalt. 30 minuters timeout, och `concurrency` med
  `cancel-in-progress` per gren/PR — vilket också betyder att två snabba
  pushar till `main` bara verifierar den sista. Det här är *inte* samma sak
  som den borttagna utrullnings-workflowen: Pages serverar fortfarande från
  grenen, CI:n publicerar ingenting.

- [x] **De sista `frogger-*`-nycklarna bytte namn till `music-studio-*`.**
  `frogger-music-editor-autosave`, `frogger-music-editor-snap` och
  `frogger-master-collapsed` var rester från Frog vs Toad. En migrering vid
  start kopierar varje gammal nyckel till sitt nya namn om det nya saknas och
  tar sedan bort den gamla; finns båda vinner den nya (den gamla kan bara vara
  en inaktuell kopia). Den körs före varje läsning, även återställningsblocket,
  så ett utkast under det gamla namnet återställs som vilket annat som helst.
  En misslyckad kopia lämnar den gamla nyckeln kvar. `frogger-*`-namnen finns
  nu bara i migreringstabellen och i `verify.js`:s migreringssteg.

- [x] **En full lagring syns.** Ett misslyckat utkast- eller
  återställningsskrivande försvann i en `catch`. `warnStorageFull()` varnar
  nu en gång per session via spara-toasten — samma ärlighet som My songs och
  presets redan har med `alert()`, men utan att tjata vid varje debouncad
  skrivning. Toasten skjuts upp med `setTimeout`, eftersom ett fel under
  uppstart inträffar ovanför `saveToastTimer` i modulen och annars skulle
  träffa dess TDZ.

- [x] **Ångra-historiken har ett tak i storlek, inte bara antal.** En
  snapshot är hela låten som en JSON-sträng. Uppmätt: `neon-drive.json` blir
  ~261k tecken, så 100 snapshots är ~26M tecken *per stack*; en typisk låt är
  ~37k. `HISTORY_BYTES_LIMIT` (8 Mi tecken — namnet säger bytes men räknar
  tecken; i V8 är ASCII-strängar en byte per tecken) hålls av `trimHistory()`
  vid varje push, äldst först. En snapshot behålls alltid, så sista ändringen
  går att ångra även om den ensam spräcker budgeten. Avvägningen: den största
  exempellåten får ungefär 30 steg i stället för 100.
  `window.__historyBytesLimit` är en testkrok i samma mönster som
  `__rowAudit`, så att `verify.js` kan pröva taket utan en låt på flera MB.

- [x] **Timing-steget i `verify.js` racade.** Det läste notpositioner ur det
  debouncade autosave-utkastet efter fasta 500 ms — en kapplöpning på en
  belastad runner. Det väntar nu på en `at`-stämpel i
  `music-studio-autosave-meta` från efter klicket (samma skrivning stämplar
  utkastet). 50 %-kontrollen är dessutom per not med en tolerans på en
  MICRO: quantize lattar om till MICRO, så en not 1/6 under en gridlinje kan
  vid halv styrka avrundas exakt *på* den, och den gamla
  summakontrollen kunde därför fallera deterministiskt.
  **Regel för nya steg:** vänta på metastämpeln, inte på en fast sleep — den
  racar 400 ms-debouncen. Testkrokarna nollställs av varje `fresh()`, så
  sätt dem per steg.

---

## Från kodgranskningen av hela kodbasen (2026-10-27)

- [x] **En not som flyttades in i nästa klipp hamnade i båda, eller i inget
  synligt.** Två varianter av samma fel. `setTrackNotes()` tömde varje klipp
  på det *fönstret visar* och lät resten ligga kvar som dolt material — men en
  not som just dragits ut ur fönstret visas inte längre, så den låg kvar dold
  i det gamla klippet och lades dessutom in i det nya. Samma objekt i två
  `notes`-listor: att flytta det första klippet flyttade noten i det andra,
  och en sparad fil fick två kopior som efter omladdning var två noter. Nu
  lämnar allt i `items` varje klipp först. Den andra varianten låg i
  anroparna: pil-nudge (båda spårtyperna) och drag av trumslag läste
  `trackNotes()` *efter* att ha flyttat objektet, så det som lämnat fönstret
  saknades i listan som skrevs tillbaka — noten blev dold i det gamla klippet
  och försvann från lanen. De läser nu listan före flytten och lägger tillbaka
  det flyttade explicit, som `startMoveNote()` och `applyItemEdit()` redan
  gjorde. Steget *Clips: a note nudged into the next clip* hittade den andra
  varianten först efter att den första var lagad; mot gammal kod faller det på
  att noten ligger kvar i klippet vid 0.
- [x] **Export WAV kunde blanda in live-ljud och lämna uppspelningen död.**
  Under renderingen pekar den globala `ctx` på `OfflineAudioContext`, så Play,
  Record eller en förhandslyssning hamnade i filen. Kastade renderingen blev
  `ctx` kvar som den förbrukade offline-kontexten och varje senare Play gick
  dit — tyst tills sidan laddades om. Och en levande kontext från en
  förhandslyssning skrevs över utan `close()`, en till per export. Nu
  `renderingWav`-flaggan (som `ensureCtx()` vägrar under, och Play/Record
  läser), `try/finally` runt rivningen, och `stopPlayback()` även när inget
  spelar. Stegets tre delar är var för sig verifierade mot sin injektion:
  oavslutad kontext, Play utan spärr (`offline: 1` startade källor) och
  rivning bortkopplad (`offline: 12` efter misslyckad rendering).
- [x] **Kortkommandon nådde editorn bakom modala dialoger.** Spärren tittade
  bara på om fokus stod i ett fält; med fokus på en knapp i Songs-dialogen
  raderade Backspace den markerade noten bakom den. Nu ignoreras tangenterna
  medan en `dialog[open]` som inte är `.tool-panel` finns — verktygspanelerna
  är icke-modala med avsikt och behåller genvägarna. Inte `:modal`: en
  pseudoklass webbläsaren inte känner får `querySelector()` att kasta.
- [x] **MIDI-import utanför E1–C7.** Noterna togs in som de var och ritades på
  kantraden (renderingen klampar raden) medan de lät på sin riktiga höjd. De
  viks nu in med hela oktaver, inte klampas: en klampad C1 blir E1 och byter
  tonklass mitt i ackordet. Levande MIDI-in släpper redan sådana noter.
- [x] **Nivåer i en laddad fil var otyglade.** `applySavedMix()` krävde bara
  att värdet var ett tal, så `gains: 50` eller `masterVol: 20` spelades rakt
  av. Nu till reglagens intervall: spårvolym 0–2, mastervolym 0–1, filter,
  FM, och masterbussen ur `MASTER_FX_REGISTRY`s egna fältgränser i stället
  för en andra kopia. Envelope-tider klampas bara till 0–10 s, eftersom
  Env-reglagen med avsikt sträcks för längre tider än de erbjuder (flera
  medföljande pads). De medföljande låtarna ligger alla inom gränserna
  (uppmätt: spårvolym ≤ 1,4, mastervolym ≤ 0,86).
- [x] **Spåret med id `harmony` spelade noterna 10 % kortare.**
  `playOnce()` gav just det id:t `durScale = 0.9`, en kvarleva från spelets
  mix. Regeln syntes ingenstans, följde id:t snarare än stämman (en
  duplicerad eller importerad kopia lät annorlunda) och gällde varje nytt
  projekt, eftersom startlayouten har ett `harmony`. Borttagen, och
  `durScale` med den, eftersom den då alltid var 1. Valt framför att göra den
  till en synlig inställning: kortare noter är redan något envelope och
  längden uttrycker. Följden är medveten: Froggy Hop, Derelict Watch, Rust
  Foundry och Space Miner Shop har spåret, och deras stämma klingar nu sin
  fulla notlängd.
- [x] **Play under väntan på hard sync-modulen.** `playing` sattes först
  efter `await hardSyncPending`, så ett andra tryck startade en andra
  transport, och Stop under väntan lämnade `ctx` null för
  `startPlaybackFrom()`. Nu `playStarting` plus en token som `stopPlayback()`
  räknar upp. Steget räknar hard sync-röster (`AudioWorkletNode`), inte
  `start()`-anrop: en sync-not är ingen källnod, och den första versionen av
  steget såg bara kanalernas LFO:er och passerade mot gammal kod.
- [x] **MIDI-export.** Spårnamnets längd skrevs som en byte; över 127 läses
  den som fortsättning och resten av spåret går ur takt. Nu `writeVarLen()`.
  Kanal 9 hoppades över en gång av en räknare och kom tillbaka efter sexton
  tonala spår; nu delar de tonala spåren de femton andra kanalerna i tur.
- [x] **Duplicera spår gav klippen nya, olika `source`.** Kopians två halvor
  av en delning gick inte att läka. Nu en ny source per original, delad
  mellan kopiorna — samma regel `duplicateSpan()` redan följde.
- [x] **Arrange: klipp utan `source`** delade nyckeln `undefined` i
  `duplicateSpan()`s karta och kom ut läkbara i hop. Nu är klippet självt
  nyckeln när source saknas. **Dolda huvuden under kolumn 0:** fäst vid en
  kant som flyttats vänster kunde ett dolt huvud hamna på en negativ kolumn.
  Det ligger nu kvar där det låg, fortfarande dolt, i stället för att kastas.
  En svans bortom låtens slut behålls som fäst, eftersom en förlängd låt och
  en utdragen kant fortfarande når den.
- [x] **Felmeddelandet vid laddning** sa "missing a rhythm track", fast en låt
  utan trumspår är giltig sedan länge.
- [x] **Pan-reglagets dubbelklick hördes inte av raden.** Det skickade
  `new Event('input')` utan `bubbles`, så `buildTrackRows()`s lyssnare på
  raden, som släpper radens cache, missade det. En senare undo tillbaka till
  den byggda panoreringen återanvände då en rad vars reglage stod på mitten.
  Nu `{ bubbles: true }`. Resten av gränssnittskoden (automation, rattar,
  notinspektören, rutnätet, spårhuvudet) gav inget mer; `help.html`s 28
  ankare och 14 bilder har alla mål, alt-text och plats i precachen, och CSS:en
  har inga odefinierade eller oanvända variabler.
- [x] **Fem verify-steg var röda bara i en full körning.** Inte tillstånd som
  läckte mellan steg, som det först såg ut: en bisektion gav ingen enskild
  skyldig (steg 7–17 fällde steg 18, men varken 7+9–12 eller 7+13–17 gjorde
  det), och en fördröjning före steget fick det att passera. Två orsaker:
  - Tre steg läste autosave-utkastet efter fasta 700 ms mot en debounce på
    400 ms. De väntar nu på villkoret.
  - Långt in i en full körning slutade headless Chrome producera frames efter
    en omladdning: en `requestAnimationFrame` som väntades på efter `fresh()`
    löstes inte inom två minuter. Hjul-scrollen panorerade aldrig och
    spelhuvudet stod still. Väntan på villkor hjälpte inte, och flaggor mot
    bakgrundsstrypning (`--disable-renderer-backgrounding` m.fl.) fick sviten
    att hänga på steg 12. `Page.bringToFront` efter varje laddning i `goto()`
    löste det: steg 7–18 röda två gånger utan, gröna två gånger med. Därefter
    173/173 i en full körning.

## Från UI-granskningen (2026-09-23)

De punkter ur granskningen som inte ändrar något flöde, gjorda i ett svep
eftersom de rör var sin del av skalet och inte krockar med varandra. De som
hängde ihop (spara, osparat arbete, menyns uppdelning, dialogerna) gjordes i
omgången efter, längre ned.

- [x] **"Back to the player" syntes på desktop och gjorde ingenting.**
  `.file-menu-item { display: flex }` vann över `hidden`-attributets
  UA-regel, så knappen stod i varje meny medan `.hidden` var sann — och
  Mobile-steget läste just `.hidden`, därför passerade det. Nu en global
  `[hidden] { display: none !important; }`, och de tre handskrivna
  `…[hidden]`-reglerna (`#arrange-move-row`, `.file-menu`, `#player`) som var
  lappar för samma fälla är borta. Steget frågar `getClientRects()` i båda
  riktningarna; mot gammal kod faller det på "should not show on a
  desktop-width editor".
- [x] **Chords och Patterns har text, och Chords en egen glyf.** De var de
  enda ikonknapparna i spårhuvudets rad; Chords ritade dessutom `scale`, som
  Transpose och Keep to scale också ritar. Ny glyf `chords` (tre nothuvuden i
  ters på en hals). Preset förblir ikon — den kritiserades inte och raden
  rymmer inte en fjärde etikett till utan att trängas.
- [x] **Raderna under spårhuvudet: ett stängkryss, rubriker som stämmer.**
  Huvudet är en kolumn, så ✕ blev en fullbreddsstapel på Auto- och Env-raden
  men en liten knapp på notlanen, som hade en egen regel. Nu `.row-close` på
  alla tre, absolut uppe till höger, med `aria-label`. Env-radens rubrik
  **byggs från radens egna gruppetiketter** i stället för en handskriven
  lista per vågform — den gamla glömde Arpeggio, som alla vågformer har.
  Knappen *Vel* heter nu **Note**, som lanen den öppnar (den visar pan och
  bend också, inte bara velocity).
- [x] **En på-färg.** Blått (verktyg, nottoggles, M/S), lila (Auto/Note/Env)
  och grönt (Loop, Ghost notes, Master FX, metronom) blev
  `--on-bg`/`--on-edge`/`--on-ink`/`--on-glow` på `:root`, blått. Rött är
  kvar för Record och Arm; gröna Play är transportläge, inte en växel.
- [x] **Bottenraden.** ~~*Master*-reglaget heter **Monitor**~~ — **återställt
  i omgången efter.** Granskningen påstod att reglaget bara är
  förhandslyssningens volym; det stämmer inte. `masterVol` ligger i
  `currentSongData()`, läses tillbaka av `applySavedMix()` och sätts i
  `buildMasterBus()`, som Export WAV delar. Namnbytet gjordes på granskningens
  ord utan att koden kontrollerades, och hjälpen fick en mening om att värdet
  varken sparas eller exporteras. Nu heter det **Master** igen, med en titel som
  säger vad det gör. Lärdomen: en granskning är en hypotes om koden, inte
  ett faktum om den.
  Keep to scale, Ghost notes och Master FX har korta textetiketter (*In
  scale*, *Ghosts*, *Master FX*); `aria-label` togs bort där den synliga
  texten nu är namnet, så namn och etikett inte kan gå isär.
- [x] **Småsaker.** Inserts *Reset* döljs när racket är tomt. Gruppen
  "Loop & Zoom" heter "Loop, markers & zoom".
- [x] **Skärmbilderna tagna om** (`node shots.js`) — `menu-open.png` saknade
  Variation och Arrange, och alla bilder med spårhuvud eller bottenrad visade
  de gamla etiketterna och färgerna.

Verify: ett nytt steg (*Track header: Chords and Patterns are named, and
every row under it closes from one corner*) kontrollerar verktygsradens
etiketter på båda spårsorterna, att Chords inte delar glyf med Keep to scale,
att alla tre ✕ är små och sitter i hörnet, att Env-rubriken nämner Arpeggio
och att Reset bara syns med inserts. Kört mot gammal kod: rött. Hela sviten:
155 gröna, ett rött — Overdub, som spelar in i realtid runt en loop och föll
under last; ensamt grönt tre gånger av tre, och inget här rör inspelningen.


### Andra omgången: flödena

De fem punkter som ändrade hur man sparar, laddar och når verktygen — gjorda
tillsammans eftersom spara, osparat arbete och menyn rör samma knappar.

- [x] **Osparat arbete försvinner inte utan fråga.** "Sparat" är en enda
  jämförelse: `savedState` är den serialiserade `currentSongData()` från
  senaste laddning, ny låt, sparning i My songs eller skrivning till fil
  (`resetHistory()` anropar `markClean()`, eftersom det är samma ögonblick
  som undo börjar om), och `isDirty()` jämför mot den. Allt som en sparning
  skulle behålla räknas alltså, och inget annat. `confirmDiscard()` frågas
  av varje väg som ersätter låten — Songs-laddningar, New song, Load .json och
  mobilspelarens lista — och `beforeunload` frågar vid stängning. MIDI-import
  frågar inte: den lägger till spår, den ersätter inget.
  **Utkastet läses nu tillbaka.** `autosave()` skriver en metapost bredvid
  utkastet (osparat eller inte, och när). En sida som startar efter en osparad
  session flyttar utkastet till `RECOVER_KEY` innan något hinner skriva över
  det, och Songs visar det som *Unsaved: namn* överst i My songs, med Load och
  Discard. En session som slutade sparad rör inte en äldre återställning.
  Sidan startar fortfarande alltid på startlayouten.
- [x] **Spara samlat.** *Save* (Ctrl+S) först i menyn sparar i My songs under
  låtens namn: frågar efter namn bara om låten saknar ett, och frågar innan
  en *annan* sparad låt med samma namn skrivs över — `savedSlot` är posten
  dokumentet kom från, och den skrivs över utan fråga, för det är vad Spara
  betyder. En kort bekräftelse visas och annonseras. I Songs ligger My songs
  före Examples, och "Save current" heter *Save as*. Filexport och -import
  står under rubriken *Files*.
- [x] **Chords-dialogen har tonart och skala.** De två väljarna driver
  bottenradens egna selects via deras change-hanterare, så tonarten har
  fortfarande en enda setter.
- [x] **Menyn har rubriker** — Song, Files, Notes, Arrangement, Tracks — och
  *Add track* / *Add rhythm track* finns också under sista spåret, utanför
  `#tracks` så att den bara innehåller spårrader.
- [x] **Verktygspanelerna har samma form.** Räckviddsraden, en delad kontroll
  om panelen har en, sedan ett block per handling: knappen först, dess egen
  kontroll på samma rad, en kort rad under. Designmotiveringarna ("the third
  axis…") är borta ur panelerna; hjälpen hade dem redan.
- [x] **Master-reglaget återställt** — se Bottenraden ovan.

### Kodgranskningen av båda omgångarna

Tre fynd, alla riktiga, två av dem sätt att förlora arbete i återställningen
som byggdes i omgången ovan.

- [x] **En andra osparad session ersatte den första.** Återställningsplatsen
  rymde ett utkast, och uppstarten skrev över det. Nu en lista, nyast först,
  högst `RECOVER_LIMIT` (5); ett utkast som redan finns läggs inte till igen,
  och varje rad laddas eller kastas för sig. Den gamla formen (ett objekt)
  läses fortfarande.
- [x] **Kastade ändringar kom tillbaka.** En laddning skrev aldrig om utkastet,
  så metaposten sa "osparat" tills nästa fördröjda autosave — och en flik som
  stängdes i det fönstret fick de kastade ändringarna erbjudna som *Unsaved*.
  Samma fönster fanns efter Save. `writeDraftNow()` är den ofördröjda
  skrivningen under `autosave()`, och `resetHistory()` (laddning, ny låt),
  Save, filsparning och laddning av ett återställt utkast anropar den direkt.
  Steget läser metaposten i samma avläsning som ser laddningen landa: med en
  väntan emellan hann den gamla kodens fördröjda autosave rätta den, och
  steget gick grönt mot trasig kod första gången det skrevs.
- [x] **Inaktuell text** i en tom My songs ("click Save current") pekar nu på
  Save i menyn.

Verify: två nya steg, båda röda mot föregående version.

Verify: fyra nya steg — Ctrl+S och frågan före laddning (att avböja lämnar
låten orörd, att spara gör att nästa laddning inte frågar), att ett osparat
utkast kommer tillbaka efter omladdning och inte erbjuds igen när det har
laddats, att tonarten kan sättas i Chords-dialogen, och menyrubrikerna,
Add track under spåren och panelernas form. Alla fyra röda mot föregående
version.

## Punkter från CoPilot GitHub

### Fas 1: Grundkvalitet (snabb)
- [x] **Höja samplingshastighet till 48 kHz** — `renderSongToWav()`s
  `const sampleRate` (som styr `new OfflineAudioContext(2, totalSamples,
  sampleRate)`) är nu `48000` istället för `44100`; `audioBufferToWav()`
  läser redan `buffer.sampleRate` dynamiskt så den behövde ingen ändring.
  Live-uppspelningens `AudioContext` lämnades orörd (kör enhetens egen
  standardfrekvens — att tvinga en specifik rate där kan tvinga fram
  onödig resampling hos webbläsaren).
- [x] **Voice Pooling** — `scheduleTone()`/`schedulePortamentoTone()` hämtar nu
  en `GainNode` ur en fast pool (`acquireVoice()`, 16 röster per
  destinationskanal) istället för att skapa en ny per not; oscillator-noden
  skapas fortfarande färsk per not (kan inte startas om enligt spec) men
  gain-noden — och dess koppling till kanalen/eko-bussen — återanvänds så
  fort en tidigare not på samma röst har hunnit klinga ut (`busyUntil`).
  Krossade noter (`note.crush`) undantas medvetet: bitcrush-kurvan
  (`WaveShaperNode.curve`) är en vanlig egenskap, inte en `AudioParam`, och
  kan därför inte schemaläggas för en framtida not — den får en egen
  engångs-`WaveShaperNode` precis som förut. Verifierat: 40 sekventiella
  noter i en tät testlåt skapade bara 4 `GainNode`-instanser (mot 40 utan
  pooling), demo-låten (flera spår samtidigt) spelar igenom utan fel.
- [x] **Enkel wavetable synthesis** — ett nytt vågformsval "NES Tri" bygger en
  kvantiserad/stegad triangelvåg (samma 32-stegs 4-bitars stairstep-sekvens
  som NES-ljudchippets triangelkanal) via en handskriven diskret
  Fourier-transform (`dftToPeriodicWave()`) till en `PeriodicWave`, cachad
  och applicerad med `OscillatorNode.setPeriodicWave()` — samma mönster
  som redan användes för duty-cycle-vågorna. Går att välja i den
  befintliga vågforms-dropdownen på vilket tonspår som helst.

### Fas 2: Pro-syntes (medel)
- [x] **FM-syntes för oscillatorerna** — ett nytt vågformsval "FM" i samma
  dropdown som Square/Triangle/Saw/Sine/NES Tri. Klassisk 2-operator-FM: en
  sinus-modulator kopplas `modulator → gain → carrier.frequency`
  (`addFmModulator()`), samma koppling som redan användes för vibrato
  (`addVibrato()`) men vid ljudfrekvens istället för ett par Hz. Två nya
  reglage — "Ratio" (modulatorns frekvens som multipel av bärvågens, 0.5–12)
  och "Depth" (0–100 %, moduleringsindex skalat mot notens egen frekvens så
  höga och låga toner får proportionerligt lika mycket sidband) — dyker bara
  upp i Envelope/Filter-panelen (nu döpt till "Envelope, Filter & FM") när
  spårets vågform är satt till FM. Depth 0 gör spåret till en vanlig sinus,
  så "neutral by default"-kontraktet gäller precis som för filtret. Sparas
  per spår (`state.fm`) i samma tre ställen som filtret
  (autosave/JSON-export, `snapshotSong`/`restoreSnapshot`, instrument-presets)
  och testat med tät notplacering + WAV-export utan fel.
- [x] **Resonant filter per spår med envelope** — varje tonspår har nu en
  `BiquadFilterNode` (lowpass) inkopplad `osc → filter → gain → …` (även
  integrerad i röst-poolen ovan: `.frequency`/`.Q` är `AudioParam`s precis
  som gain, så filtret kan återanvändas mellan noter på samma sätt).
  Cutoff/Q/Env-reglagen bor i samma rad som ADSR-envelopen (döpt om till
  "Envelope & Filter") eftersom filterenvelopen återanvänder exakt samma
  attack/decay/sustain/release-form som redan fanns
  (`applyFilterEnvelope()`/den delade `envelopeTimes()`) — ett "Env"-reglage
  (-100%..+100%) styr hur många oktaver (upp till ±4) cutoff sveps. Cutoff
  ligger som standard vid gehörsgränsen (20 kHz, olik Q) så opåverkade spår
  låter exakt som förut. Cutoff-reglaget är log-skalat
  (`sliderToHz`/`hzToSlider`) eftersom ett linjärt Hz-reglage hade slösat
  bort det mesta av sitt spann på den översta oktaven. Sparas per spår
  (`state.filter`) och ingår nu även i instrument-presets.
- [x] **Aux-send system för reverb** — en ny per-not "Reverb"-effekt (bredvid
  Bitcrush/Echo/Chorus i noteditorn), som skickar noten till en delad
  `ConvolverNode`-reverb-buss per kanal (`ensureReverb()`), parallellt med
  torrsignalen — precis den send/aux-arkitektur som efterfrågades, till
  skillnad från dagens `echo`-effekt (fortfarande en seriekopplad
  `DelayNode`, oförändrad). Impulsresponsen är genererad (inga ljudfiler i
  appen): exponentiellt avklingande stereo-vitt brus
  (`ensureReverbImpulse()`), en vanlig algoritmisk-reverb-teknik. Integrerad
  i röst-poolen via ett `reverbSend`-gain per röst, samma mönster som den
  redan existerande eko-sänden.

  **Bugg hittad och fixad under verifiering:** `ConvolverNode.buffer` kräver
  (till skillnad från `AudioBufferSourceNode`, som resamplar automatiskt) att
  bufferns samplingsfrekvens exakt matchar kontextens. Eftersom
  `renderSongToWav()` bara nollställer de kontext-bundna cacharna
  (`noiseBuffer`/`pulseWaves`/`nesTriWave`/`chanDelays`/`chanReverbs`/m.fl.,
  nu samlade i `resetAudioCaches()`) via `stopPlayback()` — som bara körs OM
  `playing` redan var sant — kunde en tidigare live-förhandslyssning (annan
  samplingsfrekvens) lämna en cachad reverb-impulsrespons som kraschade
  WAV-exporten (`new OfflineAudioContext(... 48000)`) med "buffer sample
  rate ... does not match the context rate". Fixat genom att
  `renderSongToWav()` nu alltid nollställer cacharna innan den skapar sin
  offline-kontext, oavsett `playing`-läge.

### Fas 3: Pro-mixing (långsamt)
- [x] **AudioWorklet för custom DSP** — en ny "Downsample"-effekt (lo-fi
  sample-and-hold, en klassisk chiptune-kompanjon till den befintliga
  bitcrush-effekten men för samplingsfrekvens istället för bitdjup) längst
  bak i mastersignalkedjan, innan högtalarna. Detta går inte att göra med
  någon inbyggd nod (`WaveShaperNode` formar bara amplituden per sampel,
  den kan inte hålla kvar ett sampel över flera utgångsramar) så en egen
  `AudioWorkletProcessor`-modulfil (`js/downsample-processor.js`) körs i sin
  egen audio-rendering-tråd via `audioContext.audioWorklet.addModule()` +
  `new AudioWorkletNode(ctx, 'downsample-processor', …)`. Ett "Amt"-reglage
  (0–100%) i 🎛️-panelen styr en `hold`-`AudioParam` (1–16 utgångsramar per
  hållet sampel); 0% håller varje sampel i exakt en ram, dvs. ingen
  förändring alls, samma "neutral by default"-kontrakt som resten av
  mastersteget.

  Eftersom `audioWorklet.addModule()` är asynkron men `ensureCtx()` måste
  förbli synkron (för många anropsställen använder `ctx` direkt efteråt)
  kopplas signalen inledningsvis rakt igenom (bypass) och byts sedan ut mot
  den riktiga `AudioWorkletNode`n så fort modulen har laddats
  (`ensureCrusher()`) — eftersom standardvärdet 0% låter identiskt genom
  båda vägarna märks aldrig den korta väntan i praktiken. WAV-exportens
  offline-rendering (`renderSongToWav()`) är redan `async` och kan invänta
  laddningen rent, utan bypass-trixet.

  **Bugg hittad och fixad under verifiering:** `context.createAudioWorkletNode()`
  finns inte i Web Audio API (till skillnad från `createGain()` m.fl. har
  `AudioWorkletNode` bara sin vanliga konstruktor-form,
  `new AudioWorkletNode(context, name, options)`) — det första försöket
  kraschade WAV-exporten med "createAudioWorkletNode is not a function".
- [x] **Spectrum analyzer + LUFS metering** — en ny "Meter"-grupp i
  🎛️-panelen. Spektrumvyn tappar samma post-FX `finalMix`-nod som VU-mätaren
  via en egen bredare `AnalyserNode` (`spectrumAnalyser`,
  `getByteFrequencyData()`) och ritas som 32 log-spaceade staplar på en
  `<canvas>` (log-spacing eftersom en chiptune-mix mest lever långt under
  Nyquist-frekvensen — en linjär bin-uppdelning hade lämnat det mesta av
  bredden mörk, samma resonemang som filtrets cutoff-reglage). LUFS har
  ingen inbyggd nod i Web Audio API, så en enkel ITU-R BS.1770-inspirerad
  K-viktning byggs av två `BiquadFilterNode` (high-shelf +4dB vid ~1500Hz,
  highpass vid ~38Hz) följt av en `AnalyserNode` med `fftSize 32768` (ett
  brett tidsdomän-fönster) — momentanljudstyrkan räknas ut som
  `-0.691 + 10·log10(medelkvadrat)` på det fönstret. Detta är en
  förenkling (ingen "gating" av tystnad, ingen kanalviktning för surround)
  och inte en certifierad LUFS-mätare, men ger ett rimligt "hur högt låter
  det egentligen"-närmevärde för en stereo chiptune-mix — dokumenterat i
  koden och i mätarens tooltip. Both spektrumritning och
  LUFS-uppdatering är villkorade på att 🎛️-panelen faktiskt är öppen, så
  de kostar ingenting när den är stängd.
- [x] **Parallell kompressor** — `buildMasterFXChain()`s befintliga
  EQ→kompressor-kedja grenar nu ut efter huvudkompressorn i två vägar: en
  torr (`dryGain`) och en hårt komprimerad (`parallelComp`, fasta
  inställningar — tröskel/ratio/attack/release är inte egna reglage, bara
  hur mycket av den blandas in), summerade i en delad `finalMix`-nod innan
  utgången — precis "New York"-kompressionsteknikens parallella (inte
  seriekopplade) uppbyggnad. Ett enda "Blend"-reglage (0–100%) i
  🎛️-panelen; 0% (standard) tystar den hårt komprimerade vägen helt så
  opåverkade låtar låter som förut. VU-mätaren flyttades till att tappa
  `finalMix` istället för kompressorns utgång, så den visar den verkliga
  slutsignalen inklusive den parallella blandningen.
- [x] **Sidechain support** — eftersom `DynamicsCompressorNode` saknar en
  sidokedje-ingång i Web Audio API simuleras duckningen istället genom att
  schemalägga en ren gain-envelope (`scheduleDucking()`) på en ny
  `duckGain`-nod (mellan `masterGain` och EQ/kompressor-kedjan) i takt med
  rytmspårets kick/snare-träffar — samma per-chunk-schemaläggning som
  automationskurvorna redan använder (`scheduleAutomationForChunk()`),
  eftersom rytmspårets tajming för det aktuella schemaläggningsfönstret
  redan är känd. En "Sidechain"-knapp + "Depth"-reglage i 🎛️-panelen; av som
  standard.

## Näst på tur (efterfrågat)

- [x] **MIDI-import/export** — 🎹/🎼-knapparna i Session-panelen skriver/läser
  Standard MIDI File format 1 (egen SMF-writer/parser, inga beroenden).
  Export: en track per instrumentspår (namn bevaras), tempo/taktart som
  meta-events, rytmspåret mappas till GM-slagverksnoter (kick=36 osv);
  import gör motsvarande baklänges och skapar nya tonspår + fyller på
  rytmspåret, med kolumn-snap (`quant`) och en fråga om man vill anta
  filens tempo om det skiljer sig. Per-not-effekter (bend/vibrato/arp/...)
  har ingen MIDI-motsvarighet och exporteras/importeras inte — samma
  begränsning som kodexporten redan har för automation/ADSR.
- [x] **Ljudfilsexport (WAV)** — 🔊-knappen renderar hela låten offline
  (`OfflineAudioContext`, samma synteskod som uppspelningen) och laddar
  ner en `.wav`. MP3 uteslöts medvetet (se nedan) för att hålla appen
  beroendefri.
- [x] **Rytm-mallar** — en 🥁-knapp i rytmspårets header öppnar en dialog
  med sju inbyggda en-takts-grooves (`RHYTHM_PATTERNS`): Rock, Techno,
  Disco, Swing/Shuffle, Hip-Hop, House, Breakbeat. Varje mall har en
  ▶-förhandslyssning och en Insert-knapp som lägger in mallen upprepad
  från speakerhuvudets takt till låtens slut (ersätter det som låg där;
  det som ligger före speakerhuvudet rörs inte). Mallarna är skrivna för
  4/4 (8 åttondelar/takt) och skalas mot `eighthsPerBar()` för andra
  taktarter. Swing/Shuffle-mallen sätter även Swing-reglaget till 60% för
  den klassiska "spang-a-lang"-känslan.

- [x] **Ackord i pianorullen** — spåren och ljudmotorn klarade polyfoni sedan
  länge (`songs/cinematic.json`s Strings-spår har tre noter per ackord, och
  `VOICE_POOL_SIZE` är uttryckligen tilltagen "generous for chords/arps"),
  men det gick inte att *skapa* ett ackord från editorn: varje ställe som
  la till/flyttade/storleksändrade en not behandlade "vilken annan not som
  helst som överlappar i tid, oavsett tonhöjd" som något att radera.
  Ackorden i exempelsångerna fanns bara för att de handskrivits direkt i
  JSON. Två delar: (1) all överlappslogik är nu **tonhöjdsmedveten** — en
  not krockar bara med en annan not på *samma* tonhöjd som överlappar i
  tid, vilket är exakt vad ett ackord inte är. `clearOverlaps()` fick en
  `freq`-parameter, och de tre ställen som hade egna inline-kopior av
  tidsfiltret (`nudgeSelection`, `startMoveNote`s pointerup,
  `startResize`s `maxLen` via `nextNoteStart`) fick samma villkor.
  Rytmspår är oberörda — hits är redan nycklade på `type` (vilken rad), så
  två hits i samma kolumn samexisterar över rader sedan tidigare. (2) Ett
  nytt **Chord**-fält i notinspektorn med "Add Major/Minor Chord" som
  lägger till riktiga, separata noter på tersen och kvinten vid samma
  start/längd — till skillnad från Arpeggio-knapparna ovanför, som bara
  sätter en flagga på den enda noten så att den sveper genom ackordtonerna
  i snabb följd. Kantfall vid tonhöjdstaket: om ett intervall klampas mot
  `MIDI_MAX` och landar på en tonhöjd som redan låter (grundtonen, eller
  den andra ackordtonen när båda klampas dit) hoppas den över istället för
  att staplas som en exakt dubblett — `clearOverlaps()` kan inte fånga det
  själv, eftersom den skyddar grundtonen via `exceptIdx` och aldrig ser de
  nya syskontonerna, som ännu inte ligger i spårets array. Ligger
  grundtonen exakt på taket blir knappen en no-op istället för att stänga
  inspektorn i onödan. Tre nya steg i `verify.js` täcker Pen-ackord,
  Add Major Chord, upprepat klick på samma grundton, och taket-fallet
  (verifierat att taket-testet faktiskt fäller den ostädade koden).

## Inspirerat av etablerade DAW:ar (Pro Tools m.fl.)

Genomgång av vad ett "riktigt" DAW (Pro Tools, Ableton, FL Studio) har som
denna editor saknar. Prioritetsordning nedan är en rekommendation, inte
ett facit.

- [x] **EQ/kompression på mastern** — 🎛️-knappen i mastersektionen öppnar
  ett litet panel med 3-bands-EQ (low/mid/high shelf/peak,
  `BiquadFilterNode`) och en kompressor (`DynamicsCompressorNode`),
  inkopplade sist i mastergrafen (mastergain → EQ → komp → destination,
  och VU-mätaren tappar post-FX). Standardvärden är helt neutrala (0dB,
  ratio 1:1) så gamla låtar utan dessa fält låter exakt som förut.

- [x] **Klipp (clips) — en inspelning är ett objekt på tidslinjen.** Förut
  löstes en tagning upp i lösnoter i samma ögonblick den landade; vill man
  flytta den markerade man den med marquee, och den grupperingen fanns tills
  man klickade någon annanstans. Nu är ett klipp ett **fönster** in i sitt
  material — `{ start, len, source, notes }` — så en not ljuder bara innanför
  fönstret och trim *döljer* i stället för att radera. Split (`splitClipAt`)
  och heal (`healClipsAt`) är exakta inverser: varje halva bidrar med den del
  dess fönster styrde, så split-följt-av-heal ger tillbaka ursprungsklippet
  exakt. Trim och flytt är kant- respektive greppdrag på blocket; inspelning
  blir ett eget klipp som tar marken den landar på (Pro Tools-varianten),
  där det undanträngda trimmas eller splittas runt tagningen.
  **`offset` skrevs in i planen och togs bort när den skulle fungera.** Den
  ursprungliga skissen hade nottider relativa innehållets origo och
  uppspelning på `clip.start + (note.start - clip.offset)`. Fältet var både
  onödigt och skadligt. Onödigt: allt det fanns till för — icke-destruktiv
  trim, split, flytt, slip inuti ett fast fönster — blir identiskt när noterna
  bär tidslinjekolumner och flytt skriver om dem, vilket är exakt vad ett
  gruppdrag redan gör mot samma objekt. Skadligt: översättning vid läsning
  betyder att man lämnar ut *kopior*, och appen identifierar en not med
  objektet självt (`state.selected` håller det, `multiSelected` är en mängd av
  dem, `removeHit()` filtrerar på `h !== hit`, varje drag muterar `n.start` på
  plats). Mot kopior matchade inget av det: **att radera en hit efter en split
  gjorde ingenting alls, helt tyst.** Hittat genom att proba den körande
  appen, inte ur det fallerande steget, som bara sa att en väntan tagit slut.
  **En latent bugg som fas 1 släppte och fas 3 avslöjade:** `setTrackNotes()`
  tömde varje klipp innan omfördelning, men dess indata kommer från
  `trackNotes()`, som returnerar vad fönstren *visar*. Med ett fönster dolde
  ingenting något, så den kunde inte bita; första redigeringen efter en trim
  hade kastat exakt det material trimmen ska kunna ge tillbaka.
  **Formatet gick 2 → 3.** En v2-fil laddar genom `toClips()` som ett obundet
  klipp och beter sig exakt som förut, så medföljande låtar, `js/song-data.js`
  och allt lokalt sparat är orört; `auditBundledSongs()` tar båda formerna.
  **Om verifieringen:** tio nya steg, och **sju av injektionskontrollerna
  visade att steget var fel snarare än appen** — var och en passerade mot
  trasig kod innan den rättades. De återkommande formerna: en händelse
  levererad utan träffprövning, en punkt utanför vyporten, en punkt under den
  sticky toolbaren, injektioner riktade mot grenar scenariot aldrig nådde,
  och — tre gånger — en väntan som var sann om det *föregående* läget, så
  assertionen kördes mot ett inaktuellt utkast i båda byggena. Den sista är
  nu löst strukturellt: vänta på att utkastet **ändras** från en ögonblicks-
  bild tagen före åtgärden, aldrig på ett värde som kan ha varit sant förut.

- [x] **Färgsatta klipp — ett spår, en färg.** Klippblocket ritas nu i sitt
  eget spårs färg: samma färg som spårnamnet, noterna och stripen i headerns
  vänsterkant, alla ur `trackColor()`. Ingen ny färgskala, bara ett block som
  ärver något som redan fanns.
  **Nivån var hela frågan, och den gick bara att avgöra genom att titta.**
  Noterna ovanpå blocket bär samma färg i full styrka, så ett klipp i samma
  styrka konkurrerar med sitt eget innehåll. Skjutet mot `Rust Foundry` (sju
  spår staplade, riktiga inserts) vid 5/7/9/14/20 % kroppsstyrka: **14 % och
  uppåt** gör körfältet till ett färgat kort och äter pianorullens egen
  svart/vit-radskuggning, **5 %** lämnar bärnsten och lila läsbara som brunt
  och grått. **7 %** landade rätt — spårets identitet är omedelbar, noterna
  dominerar fortfarande. Kanterna (60 %/30 %), takkapseln (45 %) och
  taktetiketten (60 %) följde med; de får ligga hårdare eftersom de är
  linjer och text, inte yta.
  **Färgerna är högre satta än de vita de ersätter** (kroppen gick från
  `rgba(255,255,255,0.022)` till 7 %) — en mättad kulör vid en given alfa
  läser dimmare än vitt gör vid samma alfa, så en ren översättning av
  siffrorna hade gett ett osynligt block.
  **Handtagens hovring lämnades vit med flit.** `.clip-edge:hover` och
  `.clip-grip:hover` svarar på "pekaren har tag i den här", vilket är samma
  fråga på varje spår och förtjänar samma svar. Identitet är vad blocket är
  till för; återkoppling är något annat.
  **En variabel per körfält, inte fyra inline-färger per klipp.**
  `addClipBlocks()` sätter `--clip-color` på `rollEl`, och `.clip`-reglerna
  ärver den — nivåerna stannar i stilmallen bredvid alla andra visuella
  konstanter, och ett spår med ett dussin klipp skriver den en gång.
  `color-mix(in srgb, var(--clip-color) N%, transparent)` löser upp till
  färgens egna kanaler vid alfa N/100 (blandningen sker med genomskinligt
  svart), vilket är vad som gör verify-steget till en **exakt** jämförelse mot
  spårnamnets färg i stället för en ögonmätning.
  **En fälla värd att skriva ned:** de vita värdena står kvar som rad före
  varje `color-mix`-rad, samma reservmönster som spelarens `vh`/`dvh`-par —
  men det räddar bara en motor utan `color-mix`. Saknas `--clip-color` blir
  deklarationen ogiltig *vid beräkning*, och då faller den inte tillbaka på
  raden ovanför utan på `unset`: genomskinlig bakgrund och `currentColor`-
  kanter. Därför finns ett förval på `:root` (samma grå som `trackColor()`
  faller tillbaka på) — och det ligger där snarare än på `.clip`, eftersom en
  egenskap satt på elementet självt slår den ärvda och varenda klipp hade
  blivit grått.
  **Verifieringen** jämför varje körfälts klippfärg mot dess eget spårnamn,
  kropp, kanter, kapsel och etikett var för sig, och kräver att kroppen
  stannar under 15 % alfa medan kanten och etiketten ligger minst dubbelt så
  hårt. Fyra injektioner kördes en i taget: borttagen `--clip-color` per
  körfält (alla klipp grå), kroppen uppskruvad till 90 %, etiketten kvar i
  vitt, kapseln kvar i vitt — alla fyra fångade. Chrome beräknar `color-mix`
  till `color(srgb …)` med 0..1-flyttal medan en inline-hex blir `rgb(…)`, så
  steget normaliserar båda till 0..255 innan det jämför; att jämföra
  strängarna rakt av rapporterade varje spår som fel oavsett färg.
  **Vad färgen inte löser**, som `TODO.md` sade från början: två klipp i samma
  spår får per definition samma färg, så det som skiljer dem åt är fortfarande
  kanten mellan dem och taktetiketten.

- [x] **Radåteranvändning — renderingen slutade bygga om spår som inte
  ändrats.** En render tömde `#tracks` och byggde varje rad: **245,9 ms vid 24
  spår**, mot de 300 ms `SCHEDULE_AHEAD_SEC` ger schemaläggaren att placera
  nästa ljudchunk. Ett drag över en stor låt kunde alltså svälta uppspelningen,
  vilket är det enda som inte får hända. Nu:

  | spår | före | efter |
  |---|---|---|
  | 5 | 60,8 ms | 30,9 ms |
  | 12 | 126,9 ms | 29,7 ms |
  | 24 | 245,9 ms | 28,6 ms |

  Ungefär platt med spårantalet, eftersom bara raden som ändrats byggs.
  **Siffrorna stod först som 20,7 ms och var fel.** Den korrigering som
  stoppade radraderingen (se granskningsposten nedan) lät markören stå kvar på
  raden som skulle bort, så varje *återanvänd* rad efter den blev insatt före
  den — och att sätta in en redan inkopplad nod flyttar den, alltså kopplar om
  den. Vinsten var borta i tre timmar och sviten var grön hela tiden: jag
  verifierade korrektheten efter den fixen och mätte aldrig om. Att släppa
  noderna som ska bort *före* jämförelsen är vad som får markören att landa på
  nästa behållna rad.
  **Idén var aldrig tveksam** — två tidigare försök återställdes för att
  signaturen måste namnge varje indata en rad ritar och en glömd betyder en
  rad som tyst slutar uppdateras. Två saker löser det här.
  *Identitet, inte bara värden.* Undo och låtladdning byter ut not-objekten mot
  värdelika kopior, så en värdehärledd signatur läser det som oförändrat och
  den återanvända radens lyssnare pekar på objekt som inte längre finns i
  låten. `serialOf()` ger varje objekt ett stabilt nummer ur en `WeakMap`.
  *En granskning som mäter uppräkningen i stället för att lita på den.* Med
  `window.__rowAudit` byggs varje återanvänd rad ändå och jämförs mot den
  behållna; en avvikelse blir ett konsolfel, och sviten underkänner varje steg
  som loggar ett. Flaggan är på för hela sviten, så alla 86 steg är ett långt
  test av om signaturen är komplett — mot varje interaktion stegen utför, inte
  mot de indata den som skrev den råkade tänka på.
  **Den betalade sig på första fulla körningen:** tre verkliga luckor
  (tonhöjdsfönstret, `inspectorOwner`, `stripFocusKey`) plus en korrekt
  skillnad som skulle normaliseras bort. Tonhöjdsluckan var dessutom orsaken
  till körningens enda stegunderkännelse — *"Chord buttons at the pitch
  ceiling"* såg två noter på samma tonhöjd, för att en återanvänd rad
  positionerade dem mot ett inaktuellt fönster. Utan granskningen hade det
  varit ett obegripligt fel i ett orelaterat steg, vilket är precis det som
  gjorde förra försöket obedömbart.
  **Två saker skrivs medvetet inte om av granskningen:** VU-maskens bredd
  skrivs av mätarloopen och `.dragging` av pekhanteraren — båda utanför
  `render()`, och det som skrivs utanför render är inte renders att
  reproducera. Lägg bara till i den listan för tillstånd med samma egenskap,
  aldrig för att tysta en verklig avvikelse.
  **Uteslutet under vägen:** att granskningen skulle kosta något mätbart. En
  körning nådde 36 av 86 steg innan sin timeout och den uppenbara misstänkta
  var granskningen, som bygger varje återanvänd rad en gång till. Mätt per
  steg, med och utan: 5/5 s, 6/6 s, 21/20 s, 8/8 s. Föräldralösa server- och
  webbläsarprocesser från den dödade körningen kollades också och fanns inte.
  Orsaken förblev okänd och var sannolikt containern — men eftersom att gissa
  vidare utan data är vad som fällde förra försöket skriver varje verify-steg
  nu ut sin egen tid. Summa stegtid i den gröna körningen: **197,2 s**, och
  det långsammaste steget 17,4 s.
  Tog också bort `laneRolls`, som skrevs på två ställen och lästes på noll.

## Kreativa genvägar (efterfrågat)

Önskemålet var inte en funktion utan ett tillstånd: *det ska vara lätt att
vara kreativ i appen*. Genomgången av vad som faktiskt stod i vägen gav ett
tydligt svar. Rytmsidan var väl försörjd — tolv grooves med fills, tre kit,
velocity, mönsterdialog med förhandslyssning. **Tonsidan hade ingenting
motsvarande**: ackordpaletten, arpeggio, och sedan ett helkromatiskt rutnät.
Där satt tröskeln, och alla fyra punkterna nedan angriper den.

- [x] **Tonart och skala.** Appen visste inte vilken tonart en låt gick i.
  Rutnätet var tolv likvärdiga rader, klaviaturen tolv likvärdiga tangenter,
  och ackordknapparna absoluta (`maj`, `m7`) snarare än relativa till något.
  För den som inte spelar är varannan not fel och det hörs först efteråt.
  Nu skuggas raderna utanför skalan, tangenterna dämpas, och tonikan är
  markerad. **Ingenting är förbjudet** — det är fortfarande möjligt att
  klicka var som helst, för att höra tonen man undviker är ofta hela poängen.
  `SCALES` är tabellen (elva skalor: kyrkotonarter, pentatonik, blues); allt
  annat går genom `degreeOf()`/`inScale()`, och `scaleClassFor()` är det enda
  stället där en rads markering avgörs — både lanens celler och gutterns
  tangenter läser den, så de kan inte säga emot varandra. `chromatic` är
  identitetsfallet: en låt skriven innan detta fanns har varken `key` eller
  `scale` och laddas exakt som förut.
  **Två gränsdragningar som är medvetna, inte förbiseenden:**
  - *Att spela korrigeras aldrig.* `snapToScale()` ligger på precis ett
    ställe, `laneCoords()` — samma regel som `snapToGrid()` följer på
    tidsaxeln — och datorklaviaturen, MIDI och step entry passerar aldrig
    där. En tagning behåller vad du spelade, precis som med timingen.
  - *En gruppdragning snäpper inte.* Att korrigera varje ton för sig hade
    dragit två av dem till samma rad, så ett ackord draget uppför lanen hade
    tyst tappat en stämma. Att flytta flera noter betyder att flytta *den
    formen*.
  Själva snäppningen (`keepToScale`) är en arbetsinställning i `localStorage`
  som Slips `snapOn`, inte låtdata: att öppna någon annans låt ska inte ändra
  vad din mus gör.
- [x] **Diatoniska ackord i notinspektorn.** Med en tonart satt inleds
  ackordpaletten av två knappar: treklangen och septimackordet som *den här
  tonarten* bygger på just den noten. De heter `ii` och `ii7`, inte `min` och
  `m7` — vilket är det som är värt att lära ut, eftersom vilka ackord som hör
  ihop är precis det en tonart talar om. Tio absoluta kvaliteter är tio beslut
  för någon som inte redan vet vilket som hör hemma; `ii` är noll.
  **Kvaliteterna står ingenstans i koden.** `diatonicIntervals()` staplar
  terser *inuti* skalan, så treklangen på durskalans andra steg blir moll för
  att skalan säger det, och den på sjunde steget blir förminskad av samma
  skäl. Det gör den rätt för varje rad i `SCALES`, inklusive de med fem eller
  sex toner, utan att någon skriver ner kvaliteterna en andra gång.
- [x] **Ackordföljder.** Den tonala motsvarigheten till `RHYTHM_PATTERNS`, och
  där av samma skäl: en tom lane är en sämre utgångspunkt än en groove man
  genast kan skriva över. Sju följder (I–V–vi–IV, Pachelbels nedgång,
  doo-wop-vändningen, ii–V–I, den andalusiska kadensen, mollvampen,
  tolvtaktsblues), ett ackord per takt, insatta från spelhuvudets takt till
  låtens slut — **samma kontrakt som `insertPatternIntoRhythm()`**, så låtens
  två halvor beter sig likadant när man börjar.
  Tabellen lagrar **skalsteg, inte ackord**: `[0, 4, 5, 3]` är I–V–vi–IV i en
  durtonart och i–v–VI–iv i en molltonart, eftersom kvaliteterna kommer från
  `diatonicIntervals()`. Därför står det inte ett enda dur eller moll i
  tabellen, därför fortsätter en följd fungera när man byter tonart under
  den, och därför är en ny följd **en tabellrad**. Verify-steget prövar just
  det: samma följd ska ge C–E–G i C-dur och A–C–E i a-moll.
- [x] **Transponering — kvantisering fast på tonhöjdsaxeln.** Beslutet att
  inspelning aldrig korrigerar det du spelar gav tiden en efterhandsfix
  (quantize) men lämnade tonhöjden utan en enda. Nu finns **Transpose** i
  menyn, med samma scope-regel som Timing (`timingTargets()`: flermarkering,
  annars markeringen, annars hela spåret): halvtoner, oktaver, **skalsteg** och
  **Fit to the scale**.
  Skalsteget är poängen. Intervallet är medvetet *inte* konstant — ett steg upp
  från E i C-dur är en halvton, från C är det två — vilket är precis det som
  gör att en melodi flyttar sig *inuti* tonarten i stället för att glida ur
  den. `scaleStep()` går utåt tills nästa ton som ligger i skalan, så en not
  som redan ligger utanför fixar sig själv genom att flyttas. Pilarna använder
  samma vandring: med Keep to scale på flyttar ↑/↓ ett skalsteg, Alt+↑/↓ är
  kromatiskt. `nudgeSelectionByScale()` går genom `transposeItems()` i stället
  för att upprepa vandringen, så tangenten och dialogen inte kan bli oense om
  vad "ett steg upp" betyder.
  **En bugg jag byggde in och som injektionskörningen fångade:** den första
  kollisionskontrollen jämförde *tonhöjder* utan att bry sig om tid. Två noter
  i olika takter kolliderar inte alls, så på en riktig stämma hade den nästan
  alltid slagit till och fått Fit att göra ingenting. Den går genom
  `notesConflict()` nu, som allt annat som placerar noter, och en not vars
  målton är upptagen **står kvar** i stället för att hela operationen backar
  eller noten försvinner — att fitta ett ackord får aldrig kosta en stämma.
  Verify-steget har ett eget fall för just det.
  `applyTiming()` och den nya `transposeItems()` delar `applyItemEdit()`:
  konfliktupplösningen är densamma på bägge axlarna (två flyttade objekt kan
  landa på varandra, och måste vägas mot både varandra och det som inte
  flyttade), så den regeln står på ett ställe i stället för två.
- [x] **Överdubbning i loopen.** Loop och inspelning fanns var för sig men
  aldrig tillsammans — och det visade sig att de nästan redan gjorde det.
  `startPlaybackFrom()` vänder till `state.loopStart` och sätter om
  `playStartCol` där, så `ctxTimeToCol()` ger rätt kolumn även på femte varvet;
  `commitNote()` går genom `clearOverlaps()`, så samma tonhöjd på samma plats
  ersätter *den* noten och lämnar övriga varv i fred. Överdubbning föll alltså
  ut av att delarna redan var rätt.
  **Det som inte var rätt:** en tangent som hålls *över* loopens skarv släpps
  på en kolumn tidigare än den trycktes på, så längden blev negativ och
  golvet `Math.max(state.grid, …)` filade tyst ner varje sådan not till ett
  rutsteg. En pad som hålls genom ett varv blev en stöt. Noten slutar vid
  loopens slut nu, vilket är där den faktiskt ljöd.
  Arbetet var därmed mest att **säga att det går** (hjälpen, README) och att
  **binda fast det** — verify-steget spelar in tre varv i en tvåtaktslopp vid
  240 BPM: två olika tonhöjder som måste överleva varandra, och en tredje
  hållen över skarven som måste bli längre än ett rutsteg. Tre injektioner
  (transporten stannar vid looppunkten, varje varv rensar spåret, skarvfixen
  borttagen) och alla tre biter.
- [x] **Dynamik — den tredje axeln.** Punkten hette "variation inom ramar" och
  var den enda där designfrågan avgjorde om den var värd något alls. Svaret
  blev att *inte* bygga en "variera takten"-knapp som skriver om det du skrivit.
  Efter quantize (tid) och transponering (tonhöjd) var det uppenbara som
  saknades **velocity**: den hade en lane för att redigera en not i taget och
  ingenting för att forma flera. Det är därför en instämplad groove eller en
  step-inmatad stämma låter som en maskin — varje not ligger på full styrka,
  vilket är det enda en spelande människa aldrig gör.
  Två operationer, bägge avsiktligt tråkiga: **Vary** är en slumpvandring runt
  varje nots *nuvarande* nivå (inte en omlottning — en stämma du redan format
  behåller sin form och slutar bara vara mekanisk om det), och **Accent the
  beat** spelar noterna som ligger på ett taktslag hårdare än de mellan. Den
  andra är den enda formen värd att koda in, för den läses ur taktarten i
  stället för att gissas; allt annat en "gör det groovigt"-knapp kunde göra är
  en genreåsikt.
  **Ingendera rör en not.** Bara velocity ändras, så tonhöjd och läge är
  exakt där du lämnade dem och värsta utfallet är en undo — vilket visade sig
  vara vad "föreslå, inte skriva över" betyder när man redan har undo. Bägge
  går genom `NOTE_LANE_PARAMS.vel`, där regeln "full styrka lagras som
  *frånvarande*" bor, så en stämma som hamnar tillbaka på full serialiseras
  som förut i stället för att växa ett `vel` på varje not.
  **Två svaga påståenden som injektionskörningen fångade**, bägge lärorika:
  att jämföra on-beat mot off-beat i *absoluta* nivåer bevisar ingenting,
  eftersom en groove redan slår hårdare på taktslaget — en accent med testet
  baklänges lämnade fortfarande taktslagen starkast och steget passerade. Nu
  jämförs varje slag mot *sig självt*: riktningen går inte att förfalska. Och
  "två tryck ger olika resultat" fångar inte en omlottning; en fast
  subtraktion gör också det. Det som skiljer dem är om objekten flyttade sig
  *olika mycket*, vilket är vad steget mäter nu.
- [x] **Duplicera spår.** "Testa samma slinga på ett annat ljud" är ett av de
  drag man gör oftast när man skriver, och krävde tidigare att man markerade
  en hel stämma, la till ett spår och klistrade in — vid vilket tillfälle
  idén oftast hunnit ta slut. Nu en knapp i spårhuvudet, bredvid Ta bort:
  kopian hamnar direkt under originalet med hela rösten med sig.
  Två detaljer som annars gör en kopia sämre än värdelös: **noterna kopieras
  per värde** (att dela objekten hade gjort de två spåren till samma stämma,
  så att dra en not i det ena flyttat den i bägge — verify-steget knuffar en
  not i kopian och kräver att originalet står still), och rösten hämtas ur
  **`SPARSE_TRACK_MAPS`** i stället för en handskriven lista, så en per-spårs-
  karta som läggs till senare följer med utan att någon går tillbaka hit. Det
  är exakt den lista fyra andra ställen tidigare skrev av var för sig och fick
  fel.

- [x] **Stämmor som följer ackorden.** En ackordföljd gav ackord, men basen
  och arpeggiot skrevs fortfarande för hand, not för not, i en tom lane. Det
  var nästa tröskel efter tonart och ackordföljder. Nu har Chords-dialogen en
  andra halva, *Follow another track's chords*: välj ett spår att följa
  (förvalt det spår som har flest ackord, så från Bass-spåret i startlayouten
  blir det det spår du just lade en ackordföljd i) och en stämma ur
  `CHORD_PARTS`. Tabellen har fem basfigurer och fem arpeggion.
  **Stämmorna lagras som ackordtoner, inte tonhöjder** (`['R', '5']`), av
  samma skäl som `PROGRESSIONS` lagrar skalsteg: en rad har inga noter i sig
  och fungerar vilka ackord som än ligger under. En ny stämma är en tabellrad.
  `readChords()` läser vad det andra spåret faktiskt spelar i sammanhängande
  spann, och `nameChord()` avgör grundton och kvalitet genom att pröva varje
  klingande tonklass som grundton; basnoten avgör vid lika poäng. Med en
  tonart satt kommer ters och kvint från `diatonicIntervals()`, samma ställe
  som ackordknapparna och ackordföljderna hämtar sina, så ett ensamt D i
  C-dur läses som Dm. Det är vad en bas under det bör anta.
  **Tre beslut som är medvetna:**
  - *Figuren startar om vid varje ackordbyte.* En grundton–kvint-bas som bar
    sin fas över ett byte hade landat det nya ackordet på kvinten. Verify-
    steget använder up-down (sex toner mot åtta åttondelar per takt) just
    därför: grundton–kvint och arp up går jämnt upp i takten och fångade inte
    en borttagen omstart när den injicerades.
  - *Stegen ligger på låtens rutnät, inte räknat från ackordets början*, så en
    stämma håller sig på slaget under ett ackord som kommer på ett offbeat.
    Ackordets eget första steg är undantaget, annars missas bytet.
  - *En stämpel, inte en länk.* Ändrar du ackorden får du infoga igen. En
    levande länk måste avgöra vad som händer med en not du redigerat för hand
    när ackorden flyttas, och det finns inget svar på det som inte ibland är
    fel. Kontraktet är detsamma som för `insertProgression()`: från
    spelhuvudets takt, till slutet, ersättande. Svansen de delar ligger i
    `writeFromBar()`, och noten de skriver i `plainNote()`.
  Registret bestäms av målspårets befintliga noter (medelvärdet), annars
  `CHORD_PART_CENTRE` (runt C2 för bas, C4 för arpeggio). ▶ spelar de två
  första takterna genom samma `chordPartNotes()` som Insert använder.
- [x] **Spöknoter.** När man skrev melodin syntes inte vad Harmony- och
  Bass-spåret spelade, och det enda sättet att se ackorden var att titta på
  ett annat spår. Nu ritas de andra tonala spårens noter svagt och streckat i
  det aktiva spårets pianorulle, i respektive spårs färg. Det görs bara i det
  aktiva spåret, eftersom en kopia av hela låten i varje lane bara är brus.
  De är dekoration, inte objekt: `pointer-events: none` så att ett klick på en
  spökton placerar en not på det aktiva spåret (det vanligaste man vill göra
  där), `aria-hidden` och utanför roving tabindex, eftersom de tillhör ett
  annat spår och nås där. En spökton utanför spårets tonhöjdsfönster utelämnas
  i stället för att klämmas mot kanten, där den skulle ritas på en tonhöjd den
  inte har.
  **Radåteranvändningen var fällan:** spöknoterna ritas från *andra* spårs
  stämmor, så ingen av det aktiva spårets egna indata ändras när de gör det.
  De står därför i `trackRowSignature()` för det aktiva spåret. Verify-steget
  ångrar ackordföljden på Harmony och kräver att spöknoterna försvinner ur
  Lead. Med signaturraden borttagen fångades det av `__rowAudit` direkt.
  Knappen (bredvid Grid) är en inställning per webbläsare i `localStorage`,
  som Keep to scale, och är på som förval: poängen är att man ser ackorden
  utan att först behöva veta att man kan be om dem.

- [x] **Tap tempo.** En *Tap*-knapp bredvid tempofältet: knacka i takt så
  följer tempot. Den är till för riffet man har i huvudet, eller i ett annat
  program, och vill skriva ned i den takt det faktiskt går.
  **Räknas på `pointerdown`, inte på `click`.** Ett klick kommer när man
  *släpper*, och hur länge fingret vilar på knappen är inte en del av slaget.
  Mätt vid släpp svajar knackningarna med hur länge varje tryck råkade vara.
  Tangentbordet når samma räkning via `click`, som en pekare också skickar
  efter sin `pointerdown`. `detail === 0` skiljer tangentbordets klick från
  det ekot. Verify-steget skickar just den kombinationen: med vakten borttagen
  blev varje intervall utom det första ~0 ms och tempot slog i taket.
  Tempot är medelvärdet av de senaste intervallen (högst åtta knackningar),
  inte det sista, så en tidig knackning knuffar tempot i stället för att kasta
  det. En paus över två sekunder börjar en ny räkning, annars hade nästa
  knackning en minut senare räknat in ett intervall på en minut.
  Fältet och Tap går nu båda genom `setTempo()`, som håller värdet inom
  40–300. Det är det intervall fältet själv deklarerar; ett inskrivet 1000 nådde
  tidigare schemaläggaren som det var.
- [x] **Euklidiska rytmer.** En andra halva i Patterns-dialogen: *k* slag
  spridda så jämnt det går över *n* steg, på ett trumljud, med rotation och
  steglängd (1/8 eller 1/16). Det är ingen kuriositet hos algoritmen. Toussaint
  visade att en stor del av världens traditionella rytmer är exakt dessa:
  E(3,8) är tresillon, E(5,8) cinquillon, E(7,12) en västafrikansk
  klockfigur. Två tal räcker alltså för att nå grooves som ingen här hade
  skrivit en `RHYTHM_PATTERNS`-rad för. Kända rytmer ligger som startpunkter i
  `EUCLID_PRESETS`, en rad var.
  **Tre beslut:**
  - *Bjorklunds konstruktion, inte Bresenhams enradare* (`(i*k) % n < k`).
    Båda sprider slagen lika, men Bresenham hamnar på en annan *rotation* för
    de flesta indata, och då hade E(5,8) inte varit den cinquillo förinställningen
    säger. Verify-steget jämför mot läroboksformen och fångade Bresenham när
    den injicerades.
  - *Ett lager, inte ett mönster.* Insert ersätter bara sitt eget trumljud i
    intervallet, från spelhuvudets takt till slutet. Lager är till för att
    staplas: kick i en omgång, rim i nästa, eller ett lager ovanpå en groove
    ovanför. Att ersätta hela spåret varje gång hade gjort det omöjligt att
    bygga något av dem.
  - *Cykeln löper vidare över taktstrecket* i stället för att börja om varje
    takt. Med steg som delar takten är det samma sak, med steg som inte gör det
    är det hela poängen: fem åttondelar mot en takt av åtta är en polyrytm, och
    en omstart vid varje taktstreck hade i tysthet gjort om den till en takt.
    Dialogen säger vilket av fallen det är ("drifts across the bar line").
  ▶ spelar två takter av lagret *tillsammans med* det spåret redan har där,
  eftersom ett lager ensamt säger lite: om fem rim fungerar beror helt på
  kicken de ligger mot. Lagret går genom `patternHitAt()`, så det hamnar på
  samma plats i stereobilden som ett mönsters träffar, och ett 1/16-lager tar
  med sig 1/16-rutnätet av samma skäl som en 16-dels-groove gör.

- [x] **Infoga och ta bort takter över alla spår.** Repeat och klipp fanns,
  men det gick inte att skjuta in två takter före refrängen eller ta bort en
  vers så att *allt* flyttade med. Man fick flytta spår för spår, och där tog
  arrangerandet slut. Nu har menyn **Arrange…**: vid takt *n*, *m* takter,
  *Insert empty bars* eller *Delete bars*.
  **En funktion flyttar tid, `shiftTime(at, delta)`**, och allt som har en
  kolumn går igenom den: varje spårs objekt *och* klippfönster,
  automationspunkter, markörer, loopgränser och spelhuvudet. Det som har en
  kolumn och lämnas utanför står kvar medan musiken flyttar sig under det,
  och det är just det fel hela avsnittet finns för att förhindra.
  Två avbildningar, en för starter och en för slut, som skiljer sig bara vid
  gränsen: något som *börjar* vid `at` flyttar med infogningen, något som
  *slutar* vid `at` står kvar. Vid borttagning försvinner det som börjar i
  intervallet, och en not som börjar före och klingar in i det kortas med det
  som skars bort i stället för att tas bort. En not som klingar över
  infogningspunkten behandlas som ett klippfönster som gör det: slutet flyttar
  med, så noten klingar vidare genom de nya takterna, och infoga följt av ta
  bort ger låten tillbaka exakt. (Första versionen behöll längden, se
  granskningen nedan.)
  **Fällan var klippen.** En delning ger *båda* halvorna en kopia av allt
  material, så ett fönster som lämnats kvar vid fel kolumn visar exakt de
  noter det rätta fönstret skulle ha visat, och rutnätet ser likadant ut.
  Felinjiceringen "flytta noterna men inte fönstren" gick först grön. Nu
  kontrollerar steget fönstrens positioner direkt: en delning vid 16 och en
  takt infogad vid 8 ska ge `[0,24)` och `[24,…)`.
  Kurvor som en borttagning tömmer går genom `setAutomationPoints()` och
  försvinner, eftersom en tom lista annars räknas som "automatiserad" av
  `fxHasAutomation()`.
- [x] **Sektioner via markörer.** Låtar byggs A-B-A-B-C-B, och markörerna
  sa redan "här börjar något". Det är ingen ny struktur bredvid dem:
  `songSections()` läser en sektion från en markör till nästa (eller till
  låtens slut), med markörens namn. En andra lista hade behövt hållas i fas
  med markörerna. Arrange-dialogen listar sektionerna med *Duplicate*
  (kopian direkt efter, resten flyttar senare), *Copy to end* och *Delete*.
  `duplicateSpan()` **kopierar innan tiden flyttas**, till de positioner
  kopiorna ska få i luckan, och öppnar sedan luckan med `shiftTime()`.
  Originalen flyttar, kopiorna (separata objekt) står där de siktades.
  Att läsa källan efteråt hade krävt att förskjutningen räknades baklänges
  för en sektion som korsar målpunkten. Kopian tar med automationen och
  markörerna inom sektionen, sin egen markör inräknad, så en duplicerad
  refräng listas som en egen sektion. Noter som kopieras in bland befintliga
  går genom `trimCopiesAgainst()`, som Repeat nu också använder i stället för
  sin egen kopia av samma regel.
  Verify-stegen använder Cinematic (sex sektioner, 21 automationspunkter)
  och jämför hela låten mot filen: varje spår, markör och automationspunkt
  efter varje operation, och infoga följt av ta bort måste ge filen tillbaka.
- [x] **Flytta en sektion.** Duplicera + ta bort gjorde det redan i två steg,
  men "flytta Bridge efter andra refrängen" är ett drag man vill göra i ett.
  Arrange har nu en rad *Move [sektion] [vart] Move*. `moveSpan()` är
  `duplicateSpan()` till målet följt av `shiftTime()` bakåt på källan — från
  `start + len` om målet låg före källan, eftersom kopians lucka då sköt
  källan framåt. Inget eget sätt att flytta automation, markörer eller
  klippfönster: kopian bär dem som Duplicate gör och snittet tar dem som
  Delete gör, så kurvan hamnar exakt på båda sidor om både lucka och skarv.
  **Fällan var längdtaket.** Kopian ligger i låten ett ögonblick bredvid
  originalet, så en låt på 72 takter fick "No room" för en flytt som inte
  ändrar längden. `shiftTime()`/`duplicateSpan()` tar därför ett valfritt
  `maxCols`, som bara `moveSpan()` höjer med sektionens längd.
  Vart en sektion kan flyttas är varje sektionsgräns utom de två den redan
  står mellan: *to the start*, *after X*, och *before* den första sektionen
  när det finns omarkerad musik före den. Två sektioner med samma namn (efter
  en Duplicate) särskiljs med takten de börjar på. Valen hålls i variabler
  och inte i selecten, eftersom varje `render()` bygger om dem; den flyttade
  sektionen förblir vald och spelhuvudet går till dess nya start, som för
  Insert/Delete bars. Loopen följer *inte* med en flyttad sektion — den
  återställs till hela låten, som när sektionen tas bort.
  Verify-steget flyttar Bridge ett steg framåt och Climax två steg bakåt i
  Cinematic och jämför hela låten mot filen (bakåt är fallet där de två
  avbildningarna slutar vara varandras invers, så en förväxling av källa och
  mål kan inte passera), flyttar vid 72 takter och kontrollerar
  namnsärskiljningen. Felinjicerat tre gånger: snitt alltid vid `start`,
  inget `maxCols`, och målen oförfiltrerade — alla tre röda.
  **Granskningen hittade det steget inte kunde se**, eftersom Cinematic har
  en kurvpunkt på varje sektionsgräns och ingen not som korsar någon:
  - *En kurva plattades ut* när den flyttade sektionen bar kurvans första
    eller sista punkt. `shiftCurve()` lade bara in skarven när det fanns
    punkter på båda sidor om snittet, så den kvarvarande sidan löpte platt
    från sin yttersta punkt i stället för att ramp in från kanten. Felet
    fanns redan i Delete av en första eller sista sektion; Move gjorde det
    vanligt. Skarven läggs nu in så fort snittet tar en punkt.
  - *En not som klingade över målpunkten blev en drönare* under hela den
    infogade sektionen: `shiftTime()` förlänger en sådan not genom luckan,
    vilket är rätt för tomma takter men fel när luckan fylls med musik.
    `duplicateSpan()` ger den tillbaka sin längd, så den klingar in i kopian
    som den klingade in i det som följde. Gällde Duplicate lika mycket.
  - *Valen följde kolumnen, inte sektionen.* En Duplicate med panelen öppen
    flyttade sektionerna under ett ihågkommet kolumnnummer. Valet sparar nu
    sin etikett också och följer den när kolumnen inte längre bär den.
  - *"To the start" slukade en omarkerad upptakt*: sektionens markör hamnade
    på kolumn 0 och upptakten blev en del av den, för nästa Delete att ta
    med sig. Med omarkerad musik först är främsta platsen nu "before Verse".
  - Mindre: ett misslyckat drag sa ingenting (en meterbyte vid 72 takter
    ger en längd som inte är hela takter; mål som inte ligger på en taktgräns
    erbjuds inte längre), statusraden behöll ett gammalt "No room" efter en
    lyckad åtgärd, meddelandet sa bara "Theme" när två hette så, och
    sektionsvalet hette "Move" precis som knappen bredvid.
  Ett nytt steg laddar en Cinematic-variant med de fallen inbyggda. Alla fem
  fixarna felinjicerade var för sig mot det — alla röda.
  **Avböjt:** att ta bort `maxCols` genom att skära källan först. Det kräver
  att `duplicateSpan()` delas i fånga/lägg med omräknade koordinater (och
  kurvvärdet vid målet läst *efter* snittet), eller att längdtaket flyttas ut
  till varje anropare som växer låten — båda sämre än en explicit parameter
  med `MAX_COLS` som förval. **Uppskjutet:** dolt material under trimmade
  klippfönster i en flyttad sektion — gjort senare, se nästa punkt.
- [x] **Move och Duplicate flyttar klippstruktur, inte bara det som syns.**
  `duplicateSpan()` kopierade `trackNotes()` — det synliga — och lade kopian
  i ett fönster över luckan. Sektionens klippgränser försvann i kopian, det
  ett trimmat fönster dolde inne i sektionen kopierades inte, och Move skar
  sedan bort källan med allt i den: **dolt material i en flyttad sektion
  försvann**, utan att något på skärmen sa det. Nu kopieras ett delat spår
  som klippstruktur: varje fönster som når in i sektionen, kapat vid den,
  med alla noter i klippet som börjar inne i sektionen (dolda inräknade).
  Luckan skärs ur fönstret som klingade över `dest` (`clearClipRange()`) och
  kopiorna läggs in, så sektionens hål följer med. Två fall till kom fram
  under arbetet, båda med ett verify-steg som sprang på dem:
  - *Ett klipp helt inne i sektionen* har material utanför den också — varje
    delad halva håller hela materialet. Originalet släpps helt av snittet,
    så det dolda utanför sektionen försvann ändå. Ett sådant klipp följer nu
    med i sin helhet.
  - *Ett fönster utanför sektionen* kan dölja material inne i den (ett klipp
    trimmat kort i slutet av versen, svansen under refrängen). Det är inte
    sektionens — inget i sektionen visar det — men snittet tog det ändå.
    `moveSpan()` lyfter nu ut det före och lägger tillbaka det efter, på
    samma avstånd från klippets kant, var klippet än hamnade. Klippet hittas
    igen via en symbolnyckel (`MOVE_KEEP`) som `{ ...clip }`-kopiorna i
    `shiftTime()` och `clearClipRange()` bär med sig.
  Ett spår med ett enda fönster över allt döljer inget och kopierar som förut.
  `coverWithWindow()` blev därmed död kod (den gjorde bara något på delade
  spår) och är borttagen.
  Verify: ett nytt steg delar och trimmar rytmspåret, flyttar takt 1 till
  slutet (fönstren, hålet och det dolda följer med) och, efter undo, resten
  till början (det ett fönster utanför döljer överlever). Rött mot `main`,
  och varje del av rättningen felinjicerad för sig mot sitt eget påstående.
  **Granskningen av ändringen** hittade tre fel till, alla riktiga:
  - *Dolda slag staplades.* Bara det ett yttre fönster dolde *inne i*
    sektionen lyftes ut. Snittet stängde samtidigt upp klippets dolda
    material bortom sektionen, och när det lyfta lades tillbaka hamnade det
    på samma kolumner — två slag per kolumn. Nu lyfts allt dolt material i
    ett sådant klipp och läggs tillbaka mot klippets kant, så materialets
    egen layout består exakt.
  - *Heal slutade fungera efter en flytt.* Kopiorna fick nya `source`-id var
    för sig, så två halvor av en delning kunde inte läkas ihop längre. Nu får
    kopiorna ett nytt id per ursprungligt id, delat mellan dem.
  - *Ett hål kopierades som en utsträckning.* Ett delat spår utan klipp i
    sektionen fick ingen kopiapost, så fönstret som klingade över `dest`
    skars aldrig — kopian visade ett fönster där sektionen inte hade något.
  Ett steg till återskapar alla tre via UI:t; varje fel injicerat för sig
  fälls av sitt eget påstående, och steget är rött mot föregående version.
- [x] **Granskningen av omgången (code review).** Fjorton fynd, alla
  åtgärdade, och alla felinjicerade mot sina steg efteråt:
  - *Undo glömde markörerna.* Arrange flyttar markörer, men undo-bilden bar
    dem inte, så ett ångrat infogande lämnade varje markör förskjuten och
    sektionerna pekade på fel musik. Markörerna ligger nu i
    `snapshotSong()`. Loopen hålls utanför med flit: den är editorläge, och
    varje loopdragning som ett undo-steg hade begravt redigeringarna.
  - *`nameChord()` lät tonarten bestämma ackordet.* Ters och kvint togs ur
    tonarten, så G-B-D i C-moll fick grundton B och ett vanligt C-E-G i
    pentatonik blev G. Nu avgör de klingande tonerna mot riktiga
    ackordkvaliteter (`CHORD_QUALITIES`), och tonarten fyller bara i det
    tonerna inte säger (`keyFill()`: en ensam grundton, en öppen kvint). Det
    rättade också omvändningar: E-G-C lästes som ett E-ackord med höjd kvint
    eftersom "vilken ters och kvint som helst" tilläts. Sexten räknas som
    ackordton, så att basen skiljer C6 från Am7.
  - *Sektioner kunde ge halva takter.* En markör kan ligga på vilken åttondel
    som helst, och en duplicerad sektion gav "8.5 bars". Sektioner går nu från
    markörens takt, och `shiftTime()` vägrar allt som inte är hela takter.
  - *Kopior på delade spår blev ett klipp per not.* `coverWithWindow()` ger
    luckan ett fönster innan materialet fylls i.
  - *En not över infogningspunkten* klingade ensam i den tomma takten och
    förlorade sin svans när takten togs bort igen. Den sträcks nu som ett
    fönster.
  - *Automationen* flyttades punkt för punkt, så en ramp över ett infogande
    töjdes ut och en duplicerad sektion saknade sina startvärden. Nu
    förankras kurvan vid kanterna (`shiftCurve()`): den håller sitt värde
    genom en infogad lucka, en borttagning blir ett steg där båda sidor är
    exakta, och en kopia omges av kurvans värden vid sektionens ändar. Två
    punkter på samma kolumn är ett steg, vilket `automationValueAt()` och
    schemaläggaren redan läste så. Verify-stegen jämför nu kurvorna på
    *värde* vid varje halvkolumn, inte på punkter.
  - *`setCols()`* var en andra funktion som ändrade låtens slut och hoppade
    över klippfönster och automation. Den går nu genom `shiftTime()`.
  - *Tempo under uppspelning* ändrades mitt i en chunk utan ny förankring,
    så spelhuvudet hoppade och inspelade noter hamnade fel. `setTempo()`
    läser var transporten är vid det gamla tempot och startar om exakt där.
  - *Tempogränsen* satt bara i fältet och Tap. `clampTempo()` används nu på
    alla ställen som sätter tempot: laddning, MIDI-import, undo.
  - *Mindre:* Insert i ackorddialogen när källan saknar ackord efter
    spelhuvudet säger nu varför och stänger inte dialogen; ett uttryckligt
    val av ett tomt spår hoppar inte längre tillbaka; ett euklidiskt lager
    släpper en markering det ersatt (piltangenten flyttade annars den
    borttagna träffen och raderade en riktig); en cykel som täcker hela
    takter beskrivs som det i stället för som en förskjutning; Delete bars
    efter låtens slut säger att takten inte finns.
- [x] **Variation på en markering.** Timing, Transpose och Dynamics
  *rättar* en stämma. Den här avviker med flit, till andra gången en takt
  kommer. *Neighbour tones* flyttar en not ett steg upp eller ned (ett
  skalsteg via samma `scaleStep()` som ↑/↓, en halvton utan tonart), *Octave
  jumps* en oktav, *Thin out* utelämnar noter men aldrig en på taktens
  ettslag, så att den tunnade stämman fortfarande landar där originalet
  gjorde. Det sista fungerar även på trummor.
  **Amount är andelen noter som rörs**, inte hur mycket de rörs: resten står
  som du skrev dem, så stämman förblir din. Äkta slump, som Dynamics' Vary:
  två tryck ska ge två svar, och undo är vägen tillbaka.
  Tonhöjdskollisioner avgörs av `moveNotesTo()`, som bröts ut ur
  `transposeItems()` så att Transpose och Variation delar regeln (en not vars
  mål är upptaget står kvar). Samma scope-regel som de tre andra dialogerna
  (`timingTargets()`).

- [x] **Hjälpen för omgången, pedagogiskt.** Allt nytt fanns i `help.html`,
  men som täta referenspunkter på fel ställen: stämmorna som följer ackorden
  och spöknoterna under *Tracks*, Arrange och Variation bredvid Pen och
  Eraser under *Tools*, tap tempo som en bisats om nedre listen. Och ingenting
  sa i vilken ordning man använder dem, vilket är hela poängen med dem.
  Nu finns en andra genomgång, **"From idea to song"**, i åtta numrerade
  steg i den ordning verktygen är byggda för: tonart och tempo → ackordföljd
  → en bas som följer den → melodin över spöknoterna → trummor och ett
  euklidiskt lager → markörer → Variation → Arrange. Varje steg säger vad man
  gör, och de flesta har en *Try*- och en *Listen for*-ruta: vad man ska
  prova, och vad man ska höra när det fungerade. Referenspunkterna flyttades
  till tre avsnitt ordnade efter uppgift (*Writing with chords*, *Drum
  grooves*, *Arranging*), och tap tempo fick en egen rad under *Transport*.
  Fem nya skärmbilder i `shots.js`, tagna från startlayouten genom appens
  egna dialoger. Arrange-bilden visade en inaktuell text i appen själv
  ("from its marker to the next one", fast sektioner går i hela takter sedan
  granskningen); den är rättad.

- [x] **Hjälpen, genomgång av resten.** Efter genomgången "From idea to song"
  lästes hela `help.html` mot appen. Det som saknades helt: **swing** (ett
  reglage i nedre listen), **zoom** och **mushjulet** på pianorullen, som
  byter oktav; utan det såg en tom Lead-rulle ut att bara täcka en oktav.
  Tangentbordslistan saknade ↑/↓ i skalsteg, Alt+↑/↓ och Shift+klick.
  Det som var fel: *Export code* lovade kod att klistra rakt in i spelets
  `audio.js`, vilket inte stämmer sedan formatet blev `RHYTHM_TRACKS`
  (se "I ett annat repo" i `TODO.md`); nedre listens rubrik räknade upp sex
  av nio fält; listan över vad en `.json` innehåller utelämnade tonart,
  effekter, kit och klipp; undo beskrevs snävare än det är; Master FX
  beskrevs som en panel fast rattarna numera ligger i inspektorkolumnen.
  Strukturen: Timing, Transpose, Dynamics och Variation är nu ett avsnitt,
  *Shaping a part*, eftersom de är samma sorts dialog; inspelning,
  overdub, stegvis inmatning och MIDI-klaviatur är *Recording*;
  vågformsväljaren flyttades från *Mixing* till *Tracks*; Env-punkten är
  uppdelad i underpunkter i stället för en mening om sex saker.

## Buggar hittade av rapporter

- [x] **PWM-svepets avtappning kopplades bort i fel ände — grafen växte utan
  gräns.** Rapporterat som "The Fitting Bay får dåligt ljud en bit in, det
  skrapar och hackar".
  **Två hypoteser med motsatt åtgärd:** klippning i signalen, eller missar i
  realtidsschemaläggningen. En offline-rendering skiljer dem åt, för
  `OfflineAudioContext` räknar ut varje sampel oavsett hur lång tid det tar —
  allt som är fel *där* sitter i signalen. Renderingen var ren: högsta topp
  0,86, noll sampel i taket över 84 sekunder. Alltså realtiden.
  **Mätningen:** en probe som lindar `AudioNode.connect`/`disconnect` och var
  sekund rapporterar utestående kopplingar per källnod. En enda
  `OscillatorNode` steg monotont — 45 → 90 → 116 efter 45 sekunder. Det var
  kanalens fria PWM-LFO.
  **Buggen:** `createPwmSource()` gjorde `sweepLfo.connect(width)` och städade
  med `width.disconnect()`. En nod kopplar bara bort sina *egna utgångar*, så
  det tog bort `width → delay.delayTime` och lämnade `sweepLfo → width` kvar.
  Varje pwm-not lämnade alltså sin avtappning på en LFO som lever hela
  sessionen, och eftersom LFO:n fortsatte referera `width` kunde den noden
  aldrig städas bort heller: **två noder per not, för alltid**, och svepet
  måste mata varenda en varje renderingskvantum. Därav "en bit in".
  Rätt ände är `sweepLfo.disconnect(width)`. Efteråt stiger antalet med varje
  schemalagd chunk och faller tillbaka till noll när noterna tar slut.
  **Vad steget måste påstå:** inte toppen — en chunk håller legitimt en
  lookahead värd av avtappningar oavsett läcka. Skillnaden är om siffran
  någonsin *kommer ner igen*. Steget samplar över flera chunkar och kräver
  både en låg botten och att sista mätningen inte är den högsta.
  Kommentaren ovanför raden var för övrigt korrekt om *när* frånkopplingen
  skulle ske (`ended`, inte `stop(t)`) och beskrev till och med följden av att
  låta bli — den var bara fel om *vilken nod* som skulle anropas.

## Ljud / export

- [x] **`Popcorn` ut, `Rust Foundry` in.** Popcorn togs bort på begäran; den
  finns kvar i headroom-tabellen längre ner som historik, men filen är borta.
  Ersättaren är industrimetall i 140 BPM, 64 takter, sju spår: ett
  E-frygiskt chuggriff *dubbelspårat* hårt vänster och höger (den enda
  produktionsknepet genren står och faller med — riffet blir brett i stället
  för högt), ringmodulerad maskindrone, FM-larm, bas och två trumkit.
  Skriven med en generator i stället för för hand: riffet är samma figur med
  variationer, och 4400 handskrivna objekt är precis så en transponering
  hamnar en halvton fel i takt 43 och ingen annanstans.
  Det som den *visar upp* är det du faktiskt hör i genren: velocity på varje
  slag (spöknoter på 0.3 mot full backbeat, hi-hats accentuerade på slaget
  och nedtryckta emellan), pukfyllningar som vandrar tvärs över stereofältet
  med `hit.pan`, skrotpercussion som klankar avsiktligt bredvid rutnätet,
  bitcrush använt som distortion snarare än som effekt, mid-scoopad EQ per
  spår *och* på mastern, parallellkompression och kickutlöst duckning.
  Portamenton sitter på dronens egna noter — de ligger kant i kant på samma
  tonhöjd, så glidet hörs inte som en tonhöjdsändring; vad det gör är att ta
  bort *omanslaget*, vilket är skillnaden mellan en drone och samma ton spelad
  sexton gånger. Inte på takt 36: dess mål är den arpeggierade noten, och ett
  glid *konsumerar* sitt mål i stället för att schemalägga det, vilket hade
  slukat arpeggiot.
  **Nivån är mätt, inte gissad**, och den här låten är just det fall som
  headroom-genomgången nedan varnade för: den har en kompressor på mastern, så
  `masterVol` skalar *inte* linjärt. 0.30 → −7.58 dBFS, 0.70 → −2.36 (linjärt
  hade förutsagt −0.22, kompressorn åt 2,14 dB), 0.86 → **−1.35 dBFS, noll
  sampel över fullskala** — samma band som de andra medföljande låtarna
  (−0.89 till −1.13). RMS landar på −17.5 mot Technos −24.3, alltså en klart
  tätare och hårdare komprimerad mix, vilket är hela poängen med genren.
  Kontrollerat separat att den *spelar* också, inte bara renderar: 12 sekunders
  uppspelning i headless, 3278 noter och 1150 slag över sju spår, inga
  konsolfel.
- [x] **Två spelslingor till Space Miner: `Orbital Standby` (lobby) och
  `The Fitting Bay` (butik).** Sedan tidigare fanns `space-miner.json`
  ("Deep Vacuum") för samma spel; det här är musik till två skärmar som
  behöver olika saker av sin musik, inte ännu ett exempel på vad appen kan.
  Lobbyn är 96 BPM, d-moll, 48 takter (2:00): i–bVI–bIII–bVII, stämförd med
  liggande gemensamma toner så paddet rör sig stegvis i stället för att hoppa
  mellan grundlägen. Butiken är 118 BPM med `swing: 55`, F-dur, 40 takter
  (1:21) — dur och ljus där lobbyn är vid och moll, så att *gå in i butiken*
  blir en hörbar händelse i stället för ett byte av bakgrund.
  **Det som skiljer spelslinga från låt är slutet.** Lobbyn svävar upp till en
  bred mittdel och drar sig sedan tillbaka till exakt den pad-och-bas-textur
  den öppnade med, så takt 48 lämnar över till takt 1 utan skarv; butikens
  sista fyra takter tunnas ut i stället för att upprepa temat, så återhoppet
  läses som en återkomst. Arpeggiot i lobbyn är medvetet *brutet* (åtta av
  sexton lägen per ackord) — en rak åttondelsström i tjugofyra takter är
  precis det som gör väntmusik tröttsam vid tjugonde genomlyssningen.
  Stämman i butiken är en **diatonisk** ters under melodin, hämtad ur en
  stege av F-durs toner i stället för ett fast intervall: en ters under Bb är
  liten och under C stor, så en transponering i halvtoner hade fått den ena
  fel oavsett vilket tal man väljer. Båda låtarna är skrivna med en generator,
  och generatorns egna `note()`/`hit()` bär samma kollisionsregler som appens
  `notesConflict()`/`hitsConflict()` — en generator är exakt där dubletter
  uppstår, och appen släpper dem tyst vid inläsning.
  **Nivån är mätt, som på Rust Foundry.** Vid `masterVol: 0.48`, renderat
  genom appens egen offline-export:

  | låt | topp | RMS | över fullskala |
  |---|---|---|---|
  | The Fitting Bay | −1.09 dBFS | −18.35 dBFS | 0 |
  | Orbital Standby | −3.82 dBFS | −18.29 dBFS | 0 |

  Butiken ligger mitt i bibliotekets band (−0.89 till −1.35). Lobbyn gör det
  *inte*, och det är ett val: de två ligger 0,06 dB från varandra i RMS,
  alltså lika starkt upplevt, och lobbyns lägre topp är dess crest-faktor
  (liggande pad, inga trumtransienter) och inte ett nivåfel. **Att
  toppnormalisera lobbyn till samma −1.1 hade varit det uppenbara greppet och
  fel**: det hade lyft den ~2,7 dB, och lugn väntmusik hade mätt sig starkare
  än industrimetallen i samma meny. Mellan två skärmar i *samma spel* är det
  inbördes förhållandet det som hörs, inte toppvärdet.
  **Spelet självt gick inte att titta på** — proxyn nekade
  `spaceminer.mirpa.se` (403 på CONNECT), så tonläget är valt utifrån vad en
  lobby och en butik gör, inte utifrån spelets grafik.
  `verify.js` behövde inget nytt steg: `auditBundledSongs()` läser hela
  `songs/`-katalogen, så de två filerna kom med i granskningen av sig själva.
  Alla 40 steg gröna. `sw.js` precachar låtarna via `songs/index.json`, så
  bara `CACHE_NAME` behövde bumpas.
- [x] **Tre nya vågformer: brus, ringmodulering och half-sine.** Nio totalt nu,
  över två rader i väljaren (nio på en rad hade gett ~19px per knapp, för litet
  för att formen ska gå att läsa; ett femkolumnsrutnät ger ~35px, bredare än de
  sex var).
  - **Noise** var den enda som faktiskt *saknades* — varje klassiskt ljudchip
    har en bruskanal, och appen hade brusbuffertar för trummorna men inget sätt
    att skriva en brusslinga på ett tonalt spår. Den är en loopad 93-sampels
    buffert (NES:ens korta LFSR-period, det som gör att det läget surrar på en
    tonhöjd i stället för att bara väsa), spelad med en `playbackRate` som får
    loopen att gå runt på notens frekvens.
  - **Ring** är en bärvåg multiplicerad med en andra oscillator via en
    `GainNode` vars eget värde ligger på 0 — modulatorn svänger den mellan −1
    och +1, så utsignalen blir produkten och inte den ena som tonar den andra.
    Den återanvänder FM:s Ratio-reglage i Envelope-panelen.
  - **Half sine** är en av OPL2:s operatorvågformer: sinusens positiva halva,
    negativa halvan platt. Till skillnad från ren sinus har den jämna
    övertoner, så den låter ihålig och rörlik.

  **Brus passade inte formen.** De andra åtta är oscillatorer och exponerar
  tonhöjd i Hz på `frequency`; brus är en buffertkälla vars `playbackRate` är i
  en helt annan enhet. Lösningen blev `createVoiceSource()`, som returnerar
  `toPitch` — en omvandling från Hz till källans enhet. Att bägge
  avbildningarna är **linjära** i frekvens är hela skälet till att bend,
  arpeggio, vibrato och FM fungerar på brus utan en andra kopia av
  schemaläggningen: absoluta mål omvandlas direkt, och djup uttryckta som en
  andel av notens egen frekvens omvandlas med samma faktor.

  Två saker som mätningen gav och gissningen inte hade:
  1. **Brus låg 5 dB över de andra** (topp 0.39 mot square 0.22) — att byta
     till Noise hoppade i nivå. Bufferten skalas nu till 0.57.
  2. **FM hashar identiskt med Sine**, vilket först såg ut som en bugg men är
     korrekt: FM:s default-djup är 0, alltså en ren sinus. Testet asserterar
     numera det uttryckligen i stället för att hoppa över det.
- [x] **PWM som tionde vågform.** Fyller den sista platsen i väljarens
  femkolumnsrutnät (tio = exakt två fulla rader). Vald för att den är det enda
  som **rör klangfärgen över tid**: vibrato rör tonhöjd, tremolo rör volym,
  FM-djupet är statiskt per spår, och `square`s duty är ett fast värde. Det är
  svepet som får en chip-lead att sjunga i stället för att stå still.
  Byggd med det klassiska analogtricket — en sågtand minus en fördröjd kopia av
  sig själv är ett pulståg vars bredd är fördröjningen, så en LFO på
  `delayTime` sveper bredden.
  **Den risk jag flaggade försvann under planeringen.** Jag skrev att två
  fasläsade sågtänder var den stora osäkerheten, eftersom Web Audio inte lovar
  att två oscillatorer startade samtidigt ligger i fas. Men den fördröjda vägen
  behöver inte en andra oscillator — den kan matas från *samma*, split i två
  grenar. Då är fasen exakt per konstruktion i stället för något att mäta och
  hoppas på. Värt att minnas: den risken var inte värd att acceptera, den var
  värd att designa bort.
  Två saker mätningen gav:
  1. **Nivån var 4,4 dB för låg** med min gissade skalning 0.62 (topp 0.134 mot
     square 0.223) — jag hade gissat åt fel håll, i tron att saw-minus-saw
     svänger bredare. 0.85 ger 0.184, alltså 1,7 dB från square.
  2. **Svepet bekräftat på en hållen not:** duty rör sig monotont 0.44 → 0.285
     över noten. Första mätningen såg rörig ut, men det var mätfelet — jag hade
     lagt 24 *separata* noter, så måttet läste över notgränser och tystnader.
  Svepet startar om vid varje not, som per-not-vibratot gör. Ett fritt löpande
  svep per spår vore en annan och större ändring. (Gjord — se nästa punkt.)
  Testet asserterar inte duty-kurvan (för brusigt mått för att lita på) utan
  **kopplingen** — att en LFO når `delayTime` — på samma sätt som vibrato-steget
  kollar att en LFO når `osc.frequency`. Det tog två försök: först krävde jag
  att *bara* PWM modulerar en delayTime, men chorus-bussen gör det legitimt vid
  varje rendering, så baslinjen är inte noll. Nu jämförs PWM mot den baslinjen.
- [x] **Fritt löpande PWM-svep per spår.** En LFO per kanal (`chanPwmLfo`),
  startad när kanalen byggs och aldrig omstartad; varje `pwm`-not skalar den
  till sin egen period genom en egen `GainNode` i stället för att skapa en egen
  oscillator. Ett spår utan kanal (inspektorns förhandslyssning) faller tillbaka
  på en not-lokal LFO.
  **Mätningen bekräftade problemet exakt.** Åtta noter i rad, duty läst ur PCM
  (saw-minus-fördröjd-saw är en rektangel vars positiva del varar (1 − duty) av
  perioden, så andelen positiva sampel ger duty direkt):
  - *Före:* 0.533 0.537 0.537 0.537 0.521 0.521 0.521 0.521 — spridning 0.016,
    samma som en ren fyrkantvågs mätbrus. Svepet fanns bara på papperet för
    korta noter.
  - *Efter:* 0.735 0.734 0.537 0.297 0.596 0.721 0.521 0.279 — spridning 0.456,
    alltså hela svepet.
  **Två saker jag hade fel om, båda fångade av mätning:**
  1. **Nivån.** Jag flaggade risken att fritt löpande svep gör noterna hetare,
     och det stämde: 0.85 gav topp 0.253 mot de andra nio vågformernas
     0.210–0.224, alltså ~1,1 dB över den högsta. En smal puls *toppar* 1,5×
     högre än en fyrkantvåg men dess RMS är 1,25 dB *lägre*, så de två ändarna
     drar åt olika håll. `PWM_LEVEL` är nu 0.75 — mittpunkten mellan att matcha
     topp i ytterlägena (0.65) och RMS i mitten (0.85) — och mäter 0.224, mitt
     i klungan.
  2. **Var frånkopplingen hör hemma.** Första versionen släppte notens uttag på
     den delade LFO:n i `stop(t)`. Men `stop(t)` anropas vid *schemaläggning*
     med ett framtida `t`, så den hade kopplat bort svepet innan noten ens
     hördes. Rätt hake är oscillatorns eget `ended`-event.
  Testet asserterar den här gången beteendet, inte kopplingen: åtta noter,
  duty ur PCM, spridningen måste överstiga 0.2 (mot 0.016 för den gamla koden)
  och ingen not får hamna utanför 25–75 %-svepet.
- [x] **Bugg från PR #84: portamento fick aldrig spårets Duty.** Jag skrev då
  att vågformsvalet var handskrivet på tre ställen och nu låg i en funktion.
  Det var fyra, och `schedulePortamentoTone` hade kvar sin kopia — som dessutom
  läste `note.duty` direkt i stället för `effectiveDuty()`, så spår-defaulten
  nådde aldrig en glidande not. Nu går den genom `createVoiceSource()` som
  alla andra.
  Testet för det tog två försök att få rätt: första versionen klickade på noten
  för att spela den, men **klick spelar förhandslyssningen, som går via
  `scheduleTone`** — inte portamento-schemaläggaren, som bara körs vid riktig
  uppspelning. Den versionen passerade glatt med buggen medvetet återinförd.
  Den trycker på Play nu.

- [x] **Neon Cathedral knastrade — den klippte.** Mätt, inte gissat: genom att
  patcha `OfflineAudioContext.prototype.startRendering` och läsa
  float-bufferten *före* 16-bitars-avrundningen låg sann topp på **1.2895
  (+2.21 dBFS)** med 1070 sampel över 1.0 (680 klippta i WAV-filen, längsta
  serien 38 sampel) — allt inom Climax-avsnittet (takt 41–56, tätast med 47
  händelser per takt). Låten hade högst summerad spårvolym av alla medföljande
  (5.45) och `masterVol: 0.5`; masterbussens EQ-boost och den parallella
  kompressionsblandningen ovanpå det tryckte den över taket. Fixad genom att
  sänka enbart `masterVol` till **0.26** (0.25 vore snarlikt men ligger inte på
  reglagets `step="0.02"`-rutnät, så det skulle visas som 0.26 ändå): fyra
  renderingar gav −1.5 till −2.3 dBFS med **noll** sampel över.
  Sänkningen är inte linjär — masterkompressorn ligger efter `masterGain`, så
  lägre insignal ger mindre kompression; 0.38 och 0.34 klippte fortfarande.
  Två saker undersöktes och avfärdades: sidechain-duckningen var *inte*
  orsaken (stängd av blev det värre — klippningen gick från 680 till 1316
  sampel, duckningen höll alltså tillbaka nivån), och de "diskontinuiteter"
  som först såg ut som defekter var master-bitcrushen (`masterCrush.amount:
  0.06` → håll 2 sampel) som gör exakt vad den är inställd på.
- [x] **Allt brus är seedat.** Punkten skrevs om
  reverb-impulsen, men den var inte den enda källan: `Math.random()` fyllde
  *tre* buffertar — impulssvaret plus de två trumbrusbuffertarna
  (`ensureNoiseBuffer()` för hi-hat/virvel/rim/shaker,
  `ensureCrashNoiseBuffer()` för crash/öppen hi-hat/ride). Att bara seeda
  reverbet hade alltså inte gett bitidentiska exporter, som var hela poängen.
  Alla tre fylls nu från `mulberry32()`-strömmar med fasta seeds.
  **Varje buffert får en egen generator**, inte en delad ström: en delad hade
  gjort varje bufferts innehåll beroende av vilka andra som råkat byggas
  först, och den ordningen varierar med vilka ljud en låt faktiskt använder —
  en låt utan crash hade fått ett annat reverb. Reverbet får dessutom en egen
  ström per kanal, annars blir de två kanalerna identiska och svansen låter
  mono. `mulberry32` använder bara `Math.imul` och `>>>`, bägge exakt
  specificerade, så strömmen blir densamma i alla motorer.
  Beteendeändringen är värd att notera: reverbet låter nu som *en bestämd*
  slumpsekvens i stället för vilken man råkade få den här sidladdningen. Ingen
  kunde ha förlitat sig på en viss, eftersom den ändrades varje gång — men det
  betyder också att en låt kan låta aningen annorlunda än den gjorde vid ett
  specifikt tillfälle.
- [x] **Skillnaden mellan två renderingar är mätt: den är ohörbar.**
  Uppföljning på punkten nedan. Jag visste att skillnaden fanns men inte hur
  stor den var, vilket är det som avgör om den betyder något. Mätt genom att
  behålla första renderingens buffert och jämföra sampel för sampel mot den
  andra (`Popcorn`, 92 s, 8,8 miljoner sampel):
  - **I flyttalsbufferten:** största enskilda avvikelse ≈ 1·10⁻⁴, alltså
    **−79 dBFS**; avvikelsens RMS ≈ 9·10⁻⁷, alltså **−121 dBFS**. Det är
    **104 dB under signalen** och överstiger aldrig 10⁻³.
  - **I den exporterade 16-bitars-filen:** **0,075 %** av samplen skiljer sig
    (6 617 av 8 832 000), och som mest med **4 LSB av 32767**.
  Slutsats: filerna är *inte* bitidentiska, men de är **hörbart identiska**.
  −121 dBFS RMS ligger ~25 dB under 16-bitarsformatets eget brusgolv. Det här
  är numeriskt brus i sista bitarna, inte en annan mixning — så det är en
  kuriositet, inte en defekt. Punkten nedan står kvar som beskrivning av vad
  som uteslöts, men den är inte värd att jaga vidare om inte avvikelsen växer.
  (Andelen *flyttal* som skiljer sig varierade själv mellan körningarna, 15 %
  respektive 31 %, vilket är precis vad man väntar sig av en liten kaotisk
  numerisk effekt snarare än av ett systematiskt fel.)
  Sidofynd: `Popcorn` toppar på **+0,4 dBFS** med 3 klippta sampel av 8,8
  miljoner. Långt ifrån Neon Cathedrals 680, och ohörbart — men det blev
  ingången till headroom-genomgången nedan.
- [x] **Headroom-genomgång av alla sju medföljande låtar.** Varje låt renderad
  offline, sann topp avläst i flyttalsbufferten *före* 16-bitars-klampningen,
  plus antal sampel över fullskala och längsta obrutna serie. Den sista siffran
  är den som avgör om något faktiskt låter förvrängt — en enstaka topp hörs
  inte, en serie på tjugo gör det.
  **Fyra av sju klippte**, och Neon Cathedral var inte den värsta:

  | låt | masterVol | topp före | över före | längsta | → masterVol | topp efter | över efter |
  |---|---|---|---|---|---|---|---|
  | Cinematic | 0.50 | +3.14 dB | 933 | 16 | **0.30** | −1.13 dB | 0 |
  | Froggy Hop | 0.50 | +2.31 dB | 264 | 27 | **0.34** | −0.93 dB | 0 |
  | Techno | 0.50 | +1.42 dB | 12 | 1 | **0.38** | −0.89 dB | 0 |
  | Popcorn | 0.45 | +0.41 dB | 3 | 1 | **0.38** | −1.01 dB | 0 |
  | Neon Drive | 0.45 | −0.67 dB | 0 | 0 | 0.46 | −0.48 dB | 0 |
  | Deep Vacuum | 0.45 | −1.09 dB | 0 | 0 | 0.46 | −0.94 dB | 0 |
  | Neon Cathedral | 0.26 | −3.54 dB | 0 | 0 | — | −3.54 dB | 0 |

  `Cinematic` klippte alltså värre än `Neon Cathedral` gjorde före sin fix (933
  sampel mot 680, +3.14 mot +2.21 dBFS), och `Froggy Hop` hade serier på 27
  sampel i följd. Bägge är dessutom bland de första låtar någon öppnar.
  **Till skillnad från Neon Cathedral skalade de här linjärt.** Den låten har
  en kompressor på masterbussen, så lägre insignal gav mindre kompression och
  sänkningen krävde tre försök; de fyra här har helt neutral masterbuss (ratio
  1:1, platt EQ, ingen parallellblandning), så toppen är proportionell mot
  `masterVol`. Förutsagt 0.861/0.887/0.895/0.886, uppmätt 0.878/0.899/0.903/
  0.890 — modellen höll, men den *kontrollerades* innan värdena fick stå kvar.
  Två val värda att stå för: `Techno` och `Popcorn` var i praktiken ohörbara
  (12 respektive 3 isolerade sampel, längsta serie 1) och sänktes ändå, för att
  "ingen medföljande låt går över 0 dBFS" är en regel som går att upprätthålla
  medan "lite klippning är okej" inte är det — det kostar dem ~2 dB nivå. Och
  `Neon Drive`/`Deep Vacuum` klippte inte alls men lagrade 0.45, vilket ligger
  utanför masterreglagets `step="0.02"`-rutnät och visas som 0.46; nu lagrar de
  0.46, alltså exakt vad reglaget redan visade. Samma skäl som gjorde att Neon
  Cathedral hamnade på 0.26 i stället för 0.25.
  Kvar att fundera på: `Neon Cathedral` ligger nu klart lägst av alla (−3.54
  dBFS topp), eftersom dess värde sattes innan det fanns någon uppsättning att
  jämföra mot. Den skulle tåla en höjning, men kompressorn gör det olinjärt så
  det kräver ny mätning — inte gjort.
## Spår-effekter

- [x] **Delay-, Chorus- och Reverb-send per spår** — en ✨ FX-knapp i varje
  spårs header (tonalt eller rytm) öppnar en panel med tre reglage,
  `state.fxSend[track] = { delay, chorus, reverb }` (0-100%,
  `getFxSend()`/`setFxSend()`). Skickar spårets `chanGain[id]` till tre
  delade globala bussar — en tempo-synkad eko-med-feedback, en
  LFO-modulerad kort fördröjning (chorus) och en `ConvolverNode`-reverb
  som återanvänder samma genererade impulsrespons som den befintliga
  per-not-reverben (`ensureReverbImpulse()`) — vars våta signal går
  tillbaka till `masterGain`, aldrig tillbaka till `chanGain[id]` själv
  (det hade slutit en ljud-feedbackslinga genom spårets egen fader, eller
  för reverbens del låtit signalen återupprepas genom sin egen
  impulsrespons om och om igen). Eftersom alla ljud på ett spår redan
  passerar `chanGain[id]` innan `chanPan`/mastern behövdes ingen ändring
  alls i not- eller trumsyntesen (`scheduleTone`, `schedulePortamentoTone`,
  de tio `scheduleKick`/`scheduleSnare`-m.fl.-funktionerna) — det är också
  därför detta blev det första effekt-reglaget som fungerar på rytmspår.
  Separat och oberoende av de befintliga per-not-flaggorna
  Echo/Chorus/Reverb (`note.echo`/`note.chorus`/`note.reverb`), som är
  oförändrade. Reverb lades till efter Delay/Chorus i en egen omgång;
  `reverb`-fältet i `state.fxSend` är valfritt vid inläsning (default 0)
  så låtar sparade innan det fanns fortfarande laddar korrekt.
- [x] **Compressor per spår** — till skillnad från Delay/Chorus/Reverb-
  sändarna ovan är detta en insert, inte en send/return: `chanComp[id]`
  (en `DynamicsCompressorNode`) splitsas in mellan `chanGain[id]` och allt
  som tidigare tappade av den noden direkt (`chanPan[id]`, VU-mätaren,
  och de tre FX-sändarna, som nu tappar av `chanComp[id]` istället —
  `createChanComp()`/`createTrackFxSends()`). Samma fyra parametrar/
  intervall/"neutral by default"-kontrakt (`ratio: 1`) som
  master-kompressorn (`getTrackComp()`/`setTrackComp()`,
  `state.comp[track] = { threshold, ratio, attack, release }`), i samma
  ✨ FX-panel som sändarna, under en delare. Eftersom det bara sätts in i
  kanalkedjan (ingen ändring i not- eller trumsyntesen, precis som
  send-reglagen) fungerar det på rytmspår direkt.
- [x] **Delay/Chorus/Reverb-send automatiserbara över tid** — efter
  användarfeedback (skärmdump av ✨ FX-panelen bredvid den befintliga
  Automation-panelen: "kan man inte reglera procenten över tidslinjen som
  för volym?") gick vi hellre den vägen än att bara flytta de statiska
  reglagen till vänsterpanelen (7 reglage hade blivit trångt i den ~150px
  smala spalten, och hade ändå inte löst det egentliga önskemålet).
  Automation-dropdownen (som redan hade Volume/Pan) fick tre nya poster,
  `AUTOMATION_PARAMS = ['gain','pan','delay','chorus','reverb']` — hela
  den befintliga kurveditorn (`renderAutomationRow`, drag/dubbelklick,
  SVG-ritningen, `scheduleParamAutomation()`) var redan helt
  parametergenerisk, så själva utökningen blev nästan bara
  konfiguration: nya poster i `AUTOMATION_RANGE`/`AUTOMATION_LABEL`, nya
  formatterare för axel-etiketter/punkt-tooltips (`AUTOMATION_AXIS_FORMAT`/
  `AUTOMATION_POINT_FORMAT`, ersätter en `param === 'gain' ? ... : ...`
  som bara var skriven för två parametrar), tre nya rader i
  `scheduleAutomationForChunk()` som rampar `trackDelaySend[id].gain`
  m.fl. precis som volym/pan redan rampar `chanGain[id].gain`, och en
  bugg-fix i `applySavedMix()` som hårdkodade `['gain','pan']` (utan den
  hade sparade Delay/Chorus/Reverb-kurvor tystats bort vid inläsning).
  Den statiska ✨ FX-panelens reglage rördes inte alls — de fungerar
  redan som basvärde när ingen kurva finns, exakt som volym/pan-
  reglagen i spårhuvudet redan gör. Compressorns fyra parametrar är
  medvetet fortfarande bara statiska reglage (mindre naturligt att
  automatisera ratio/attack/release).
- [x] **Bitcrush och Tremolo per spår** — efter en fråga om vilka av
  per-not-effekterna (bend/vibrato/duty/arpeggio/portamento/bitcrush) som
  skulle passa som spår-nivå-effekt, valde vi de två som redan har
  precedens i koden som "hel-kedja"-effekter snarare än ren
  not-artikulation: bitcrush finns redan som en master-bus-insert
  (`DEFAULT_MASTER_CRUSH`, `ensureCrusher()`), och tremolo är ett klassiskt
  helspårs-pedal-insert i riktiga mixerkedjor. Bend/vibrato/duty/arpeggio/
  portamento är genuint per-not-artikulation och fick ingen spår-variant.
  Båda är inserts i samma kedja som Compressorn:
  `chanGain[id] → chanComp[id] → chanCrush[id]? → chanTremolo[id] →
  chanPan[id]/VU-mätaren/de tre FX-sändarna` — sändarna och VU-mätaren
  tappar nu av `chanTremolo[id]` (kedjans sista led) istället för
  `chanComp[id]` direkt, så en crushad/tremolo:ad signal hörs korrekt även
  i sändarna och mätaren. Bitcrush (`state.crush[track] = { amount }`,
  `getTrackCrush()`/`setTrackCrush()`) återanvänder samma
  `AudioWorkletProcessor`/formel som master-crushern
  (`crushAmountToHold()`, `js/downsample-processor.js`) — en instans per
  spår istället för en för hela mixen, med samma bypass-tills-laddad-dans
  (`ensureTrackCrusher()`, jfr `ensureCrusher()`) eftersom `ensureCtx()`
  måste förbli synkron. Tremolo (`state.tremolo[track] = { rate, depth }`,
  `getTrackTremolo()`/`setTrackTremolo()`) är en LFO kopplad till en vanlig
  `GainNode`s egen `.gain`-`AudioParam` (`createChanTremolo()`) — samma
  knep som chorus-bussen redan använder på `delayTime`, fast på gain;
  `depth: 0` gör svängningen till noll så gain ligger fast på exakt 1
  (rate då irrelevant), och vid `depth: 1` svänger gainen mellan 0 (tyst)
  och 1 (spårets egen nivå), aldrig högre — klassiskt förstärkar-tremolo-
  beteende. Independent av per-not-flaggan `note.crush` (en fast
  16-stegs-`WaveShaperNode`, inget reglerbart "amount"); ingen
  per-not-motsvarighet till tremolo finns alls. Båda är medvetet bara
  statiska reglage (som Compressorn), inte automatiserbara över tid.
- [x] **✨ FX-panelen flyttad in i spårhuvudet** — efter feedback (skärmdump)
  om att Delay/Chorus/Reverb/Compressor/Crush/Tremolo-reglagen låg ute på
  samma yta som pianorullen/rytmgriden: "Kan dessa placeras på samma
  ställe som volym och pan-reglagen? Typ när man klickar på fx-knappen
  så expanderade den ytan." Till skillnad från Automation/Envelope (som
  båda genuint behöver pianorullens bredd — en kurva ritas mot
  tidslinjens kolumner, `renderAutomationRow()`/`renderAdsrRow()`) är
  varje FX-reglage bara ett statiskt per-spårs-värde utan tidsaxel, så
  det fanns ingen teknisk anledning att panelen låg i den breda ytan —
  den hamnade där bara för att den återanvände samma "extra
  `.track`-rad"-mekanik som redan fanns. `renderFxSendRow()` (en hel
  bred rad) ersattes av `buildFxPanel()` (ett kompakt rutnät med 2
  kolumner, `.th-fx-panel`) som byggs in direkt i `buildHeader()`s
  vänsterkolumn — headerns höjd expanderar helt enkelt nedåt när man
  klickar ✨ FX, precis som efterfrågat, istället för att lägga till en
  rad. Samma 10 fält/samma logik (`getFxSend`/`setTrackComp`/
  `getTrackCrush`/`getTrackTremolo` m.fl., `apply*()`, `autosave()`)
  återanvänds oförändrat — bara renderingen skrevs om, ingen ändring i
  ljudgrafen. En liten `addFxField()`-hjälpfunktion konsoliderar det
  som tidigare var fyra nästan identiska fält-byggande loopar.
- [x] **Per-spårs EQ** — sista punkten på den ursprungliga önskelistan
  (delay/eko, compressor, chorus, reverb, bitcrush och tremolo var redan
  klara). Tre biquads per kanal med samma band som master-EQ:n (200Hz
  low shelf, 1kHz peak, 4kHz high shelf, ±12dB), placerade **först** i
  insert-kedjan: `chanGain[id]` → `chanEq[id]` → `chanComp[id]` → …, så
  kompressorn reagerar på den formade signalen i stället för råsignalen —
  vanlig konsolordning. `TRACK_FX_REGISTRY` gjorde jobbet den byggdes för:
  en tabellrad gav både panel-UI, inläsning/validering och Reset gratis;
  bara ljudgrafen (`createChanEq()`/`applyTrackEq()`) och Song I/O:s
  handskrivna objektliteraler behövde röras. Två detaljer värda att minnas:
  `chanEq[id]` är ett `{low, mid, high}`-objekt och inte en nod, så
  `removeTrack()`s generiska `disconnect()`-loop kan inte städa den — den
  hanteras explicit. Och formateringen följer master-EQ:ns `6.0dB` i
  stället för `+6.0dB`; ett `+` på boost hade varit lite tydligare på en
  bipolär kontroll, men två olika dB-format i samma app är värre.
  Verifierat att de verkliga `BiquadFilterNode`-instanserna får rätt
  gain genom att patcha `createBiquadFilter` före sidladdning — DOM-testet
  ser bara reglagen, inte ljudgrafen.

### Luckor mellan per-not och per-spår

Efter en genomgång av bägge uppsättningarna: fem effekter finns på bägge
ställena (Tremolo, Bitcrush, Chorus, Reverb, och per-notens Echo mot
spårets Delay), men aldrig som samma implementation — per not är de
binära flaggor med hårdkodade värden, per spår reglerbara sends/inserts,
och de är avsiktligt additiva (se `TRACK_FX_REGISTRY`). Det som återstår
är asymmetrierna, i den ordning de bedöms vara värda att bygga:

- [x] **Velocity per trumslag.** Rytmspår hade inget per-not-lager alls:
  `state.selected` sattes bara från tonala notvägar, så ett slag öppnade
  aldrig inspektorn. Nu är slag valbara (klick, penna, Shift+piltangent) och
  får en egen kort inspektorpanel — trumma, takt/slag, **Velocity** (10–100%,
  samma intervall/steg/format som den tonala) och Radera. Det är hela listan
  med flit: ett slag har varken tonhöjd, längd eller per-not-flaggor, och för
  trummor bor de effekterna på spårets ✨ FX-panel ändå.
  Tre saker gjordes medvetet:
  1. **`vel` saknas = full.** Inspektorn *tar bort* egenskapen vid 100% i
     stället för att skriva `vel: 1`, så en låt som aldrig rört velocity
     serialiseras byte för byte som förut. `hitVel()` är enda läsaren och
     klampar där, så en handredigerad fil inte kan ge en trasig gain.
  2. **En anropspunkt, inte tio.** All uppspelning går genom
     `scheduleDrum(type, startAt, destGain, vel)`, som lägger velocity som en
     vanlig `GainNode` framför destinationen. Att i stället tråda ett
     `vel`-argument in i de tio schemaläggarna hade betytt att skala varje
     `exponentialRampToValueAtTime` för hand — snaran har två envelopper,
     klappen tre — alltså tio chanser för samma faktor att glida isär. Vid
     full velocity läggs ingen nod in alls, så en orörd låt bygger exakt
     samma graf som förut (viktigt när en offline-rendering schemalägger
     tusentals slag).
  3. **`state.selected` heter nu `{ track, item }`.** Den kan hålla en not
     *eller* ett slag, och `selectItem()`/`deleteItem()` hanterar bägge — en
     tonal och en rytmisk kopia hade bara drivit isär. Omdöpningen avslöjade
     direkt en destrukturering (`const { track, note } = state.selected`) som
     tyst blivit `undefined`; enkelnots-nudgen läste `len`/`freq` och behövde
     en egen rytmgren.
  På vägen: MIDI-velocity round-trippar nu åt bägge håll för både noter och
  slag (parsern läste note-on-velocity och slängde den, så allt importerades
  på full nivå och trummor exporterades med hårdkodat 100), och
  multi-nudgen av slag jämförde `s.start === h.start` inline i stället för
  `hitsConflict` — att flytta en kick in i en kolumn raderade alltså en
  omarkerad hi-hat som redan låg där. Sjätte instansen av precis den bugg de
  delade predikaten finns för.
- [x] **Vibrato per spår.** Tonala spår har nu Rate + Depth (i cent, 100 = en
  halvton) i ✨ FX-panelen. **Min uppskattning om mekanismen var fel**: jag
  skrev att det bara var "en rad i registret plus en LFO i kanalkedjan",
  eftersom `addVibrato()` och `addTremolo()` är nästan identiska funktioner.
  Funktionerna är det, men kopplingen är det inte. En LFO på kanalens gain
  kan forma en redan summerad signal; att böja dess *tonhöjd* går inte att
  göra nedströms — det måste nå varje nots egen oscillator. Alltså är detta
  den enda posten i `TRACK_FX_REGISTRY` som inte är en insert: den trådas in
  i `scheduleTone()`/`schedulePortamentoTone()` bredvid ADSR/filter/FM.
  Samma sak gör den också till registrets enda `tonalOnly`-post — ett
  trumslag har ingen oscillator att böja — vilket krävde ett nytt filter
  (`trackFxFor()`) som både panelen och `applySavedMix()` går igenom.
  Två detaljer värda att minnas: djupet anges i cent och skalas med notens
  egen frekvens, så vibratot är samma musikaliska intervall i alla lägen (i
  Hz hade det varit ohörbart i botten och vilt i toppen); och den *adderas*
  till per-not-flaggan i stället för att ersätta den, eftersom bägge kopplar
  in en LFO i samma `osc.frequency` och `AudioParam`-ingångar summerar — samma
  kontrakt som Crush och Tremolo redan har.
  `apply` är en medveten no-op: en nots LFO skapas med noten, så en ändring
  slår igenom vid nästa schemalagda chunk, precis som en ändring av vågform,
  ADSR eller filter.
- [x] **Duty cycle-default per spår.** Ligger i Envelope-panelen (`E Env`) och
  visas bara för `square`-spår, efter samma regel som FM-reglagen bredvid: en
  vågformsspecifik per-spårs-synthinställning visas bara för den vågform den
  gäller. Notens eget värde vinner fortfarande; `null` på noten betyder ärv.
  Två saker föll ut av det här som är värda att notera:
  1. **Inspektorns två identiska alternativ betyder nu olika saker.** Duty-
     listan hade både `null → "Standard (50%)"` och `0.5 → "50%"`, som gjorde
     exakt samma sak. Nu ärver det första spårets värde och heter "Track
     default (…)" med spårets aktuella siffra i, medan det explicita 50%
     tvingar en vanlig fyrkant oavsett vad spåret står på.
  2. **Vågformsvalet var handskrivet på tre ställen** — huvudoscillatorn,
     chorus-oscillatorn bredvid den, och portamento-schemaläggarens — så att
     lägga till spår-defaulten hade gjort det till tre nästan identiska
     fyrgrenskedjor. Nu en funktion, `setOscWave()`, och upplösningen mellan
     not och spår sker på exakt ett ställe, `effectiveDuty()`.
  Dessutom bundlades de fem sakerna ett spår bidrar med till en nots ljud
  (ADSR, filter, FM, vibrato, duty) till ett `voice`-objekt
  (`getTrackVoice()`). Schemaläggarna tog dem som en svans av fem valfria
  positionsparametrar — duty hade blivit den sjätte, och det är så ett
  argument hamnar ett steg fel. En ny per-spårs-inställning är nu ett fält i
  stället för ännu en plats i ordningen. Duty ingår också i spår-presetarna
  (`'duty' in preset`, inte sanningsvärde — `null` är ett riktigt värde här,
  och presetar sparade före duty saknar nyckeln helt och ska inte nollställa
  den).

Åt andra hållet saknar per-not-lagret EQ, kompressor, ADSR, filter, FM och
vågform. Det är avsiktligt: de hör hemma på kanalen, inte på en ton — och
med pan per not på plats är asymmetrierna i den här listan slut.

## Rytmspår

- [x] **Fler slagverksljud i kittet** — utökat från 6 till 10 ljud:
  kick/snare/rim/hihat/open hi-hat/shaker/tom/clap/crash/ride
  (`RHYTHM_ROWS`/`RHYTHM_LABELS`). Varje ljud har en egen
  syntesfunktion (`scheduleRim`/`scheduleOpenHat`/`scheduleShaker`/
  `scheduleRide` m.fl.) och en egen färg i griden; MIDI-export/import
  mappar dem mot lämpliga GM-slagverksnoter (`GM_DRUM_NOTE`/
  `GM_DRUM_REVERSE`).
- [x] **Flera rytmspår (delat kit)** — en ＋ 🥁 Add rhythm track-knapp
  bredvid ＋ Add track (`addRhythmTrack()`) lägger till fler rytmspår.
  Alla delar samma fasta 10-delars kit (`RHYTHM_ROWS`/syntesfunktionerna
  är fortfarande globala) men är annars helt egna spår: egna träffar,
  egen volym/pan/mute/solo, kan tas bort (`canRemoveTrack()` — minst ett
  rytmspår måste alltid finnas) och flyttas (`moveTrack()` tillåter nu
  ombyte inom samma "kind"; tonala spår kan aldrig hoppa förbi ett
  rytmspår eller tvärtom). De dryga femtio ställena som antog exakt ett
  spår med id:t `'rhythm'` (rendering, syntesens fasta
  `chanGain.rhythm`-destination — nu en `destGain`-parameter på alla tio
  `scheduleX()`-funktionerna — urklipp, nudge, region-repeat,
  JSON-spara/ladda) generaliserades till att loopa över det nya
  `RHYTHM_TRACK_IDS` (mirror av `PITCH_TRACKS`) eller läsa det aktiva
  spårets id; undo/autosave/`snapshotSong()` behövde inga ändringar
  eftersom de redan serialiserade `trackList`/`tracks` generiskt.
  MIDI-export fungerade redan generiskt (varje rytmspår blir en egen
  namngiven MIDI-track på kanal 10); MIDI-import slår fortsatt ihop alla
  kanal-10-händelser i en fil till det första rytmspåret, eftersom GM
  inte har någon standard för att skilja flera trumspår åt inom en fil.
  "Export as code" bytte format från ett enda `RHYTHM_TRACK`-objekt till
  en `RHYTHM_TRACKS`-array (även uppdaterat i `js/song-data.js`) — ett
  medvetet formatbrott mot Frog vs Toad-spelets nuvarande kod, som ligger
  i ett separat repo utanför den här kodbasen.
- [x] **Velocity och fills i rytm-mallarna.** Mallarna lade in varje träff
  på full styrka och tilade samma takt rakt igenom — funktionellt, men det
  lät som en trumautomat, och det var mallarna som lät så, inte kittet.
  Två tillägg, båda som *data* i `RHYTHM_PATTERNS` snarare än kod:
  1. **Accenter.** Varje träff i varje mall har nu en avsedd styrka:
     backbeat och kick fullt, hi-hats accentuerade på slaget (~0.85) och
     ghostade mellan (~0.45–0.5), texturer (shaker, en fjädrad jazzkick)
     klart under. Värdena följer `hitVel()`s regel — **frånvarande betyder
     full** — och `patternHitAt()` skriver bara ut `vel` när den faktiskt
     ligger under 1, så en instämplad mall serialiseras inte större än
     samma träffar utplacerade för hand. Mätt på Rock: 62 av 93 träffar
     bär en velocity, resten är fulla och alltså egenskapslösa.
  2. **Fills.** Varje mall har en andra en-takts-`fill` som används på
     phrasens sista takt. Phraselängden väljs i dialogen (`FILL_EVERY_CHOICES`
     — aldrig / 2 / 4 / 8 takter, default 4) och räknas från *insättnings*-
     takten, inte från låtens takt 1, så frasindelningen följer var
     spelhuvudet står. Takten *efter* ett fill öppnar med en crash — det är
     hela poängen med ett fill, och utan den låter det som ett misstag i
     stället för en upptakt. Crashen läggs in via `hitsConflict()`, inte
     blint: Breakbeat crashar redan på sin egen etta.
  En dropdown i stället för en per-rad-inställning, eftersom phraselängd är
  en egenskap hos *insättningen*, inte hos en groove. Varje mall fick också
  en egen `▶ fill`-knapp — annars är enda sättet att höra ett fill att
  stämpla in mallen och spela fyra takter.
  Testet asserterar beteendet i griden: takt 1–3 lika, takt 4 annorlunda,
  crash på takt 5 och ingen tidigare, exakt *en* crash på Breakbeats takt 5,
  och med fills avstängda alla takter identiska och noll crasher. Det tog två
  försök att få rätt: första versionen jämförde hela aria-etiketten, som
  innehåller taktnumret — så "takt 1 ≠ takt 2" var sant av fel skäl och
  testet föll mot fungerande kod.
- [x] **Tre mallar till: Funk, Half-time, Bossa Nova.** Sju blev tio. Valda
  för att de ligger *långt* från de befintliga snarare än att vara
  rock-varianter, och de använder olika delar av kittet (rim, ride, shaker,
  tom).
  **Funk tvingade fram en riktig upptäckt om kolumnenheten.** Jag antog
  först att mallarna satt fast på åttondelar, vilket hade gjort funk
  meningslös — ghost notes lever på sextondelar. Men kolumnenheten är en
  åttondel medan positioner re-lattice:as till `MICRO` (1/6 av en), så
  `start: 0.5` *är* en sextondel och `1/3` en triol; griddropdownen erbjuder
  redan bägge. Kontrollerat i node att `quant()` ger tillbaka 0.5, 1.5, 3.5,
  7.5 exakt, och att `quant(8 + 0.5) === 8.5` — annars hade `hitsConflict`s
  `a.start === b.start` blivit opålitlig.
  **Men rendering avslöjade nästa problem:** en träffs block ritas en
  *gridsteg* brett (`renderRhythmTrack`), inte ett kolumnsteg — så på
  default-griden 1/8 hade två sextondelar ritats ovanpå varandra. Grooven
  hade funnits där och varit oläsbar. Lösning: ett valfritt `grid`-fält på
  mallen som sätts vid insättning, exakt som `swing` redan gör. Funk sätter
  `grid: 0.5`.
  Bossa fick ett tredje valfritt fält, `crashAfterFill: false` — dess "fill"
  är en clave-vändning, inte en upptakt, och en crash ovanpå är helt enkelt
  fel genre.
  Testet utökat med fyra assertioner, alla verifierade mot injicerade buggar:
  griden byts till 1/16 vid Funk (*"got 1/8"*), sexton hi-hats i Funks första
  takt — vilket är det som faktiskt pinnar sextondelsplaceringen, eftersom
  åtta åttondelskolumner inte rymmer sexton (*"got 15"*), Bossa lägger in noll
  crasher (*"but one was inserted"*), och varje rad i biblioteket har både
  beskrivning och fill (*"pattern 'Half-time' has no fill"*). Den sista tog
  två försök: första injiceringen lade `fill: null` *före* det riktiga
  `fill:`-fältet i samma objektliteral, så den senare vann och buggen fanns
  aldrig — testet såg ut att missa något det i själva verket fångar.
- [x] **Reggae (one drop) och Trap — tolv mallar.** Bägge rena tabellrader.
  **Reggae definieras av en frånvaro:** ingen kick på ettan alls, kick och
  cross-stick tillsammans på trean, och hi-hatens accenter *omvända* — svagt på
  slaget, starkt mellan. Det är den tomma ettan som är stilen; lägger man något
  där blir det ett långsamt rockbeat med annan hi-hat. Testet asserterar just
  frånvaron, eftersom ingen mängd eller spridning fångar den.
  **Trap tvingade fram ett val om rastret.** Det är den enda mallen som blandar
  två underdelningar: sextondelar i hi-hat-linjen och en trioroll. Båda finns på
  MICRO-gittret (1/2 respektive 1/3 av en åttondel) — men *trettiotvåondelar
  finns inte*, en fjärdedels åttondel ligger utanför och `quant()` snäpper den
  till triolen. Så rollen är skriven som trioler, vilket är ett verkligt
  trap-tempo och inte en approximation av ett.
  Griden sätts till `1/3` (1/16 T), inte `0.5`: en träffs block ritas ett
  *gridsteg* brett, så på 1/16 hade triolerna (1/3 isär) överlappat, medan på
  1/16 T är varje block en tredjedels kolumn och både sextondelarna och
  triolerna går att läsa. Kontrollerat i node först att triolpositionerna är
  exakta och skilda från sextondelarna (`quant(7.5) ≠ quant(7⅔)`).
  Trap-testet **mäter** i stället för att lita på tabellen: det läser
  hi-hatarnas ritade x-positioner, tar avstånden mellan dem och kräver att två
  av dem står i förhållandet 3:2 — inget annat i appen producerar det.
  Bägge assertionerna verifierade mot injicerade buggar: en kick på ettan
  (*"found 3 kick(s) there"*) och alla mönsterträffar snäppta till
  sextondelsgittret (*"measured Infinity from [0,8,16]"*). Den andra visade
  också att ett nollavstånd — två hi-hats i samma kolumn, vilket `hitsConflict`
  räknar som krock — förtjänar ett eget felmeddelande i stället för en
  Infinity-kvot, så det lades till.
- [x] **Startupplägg i stället för ett tomt rytmspår — och två buggar det
  avslöjade.** Appen startade med ett enda tomt Rhythm-spår. Nu startar den med
  `STARTER_TRACKS`: Lead (square), Harmony (square, 25 % duty), Bass (triangle),
  Pad (pwm, långsam ADSR) och kittet. Det är NES:ens egen kanaluppsättning —
  två pulskanaler, en triangel som bas, brus till trummor — vilket är vad appen
  är en modell av; andra pulsen ligger på 25 % så den läses som en *egen* stämma
  i stället för att dubbla leaden. Motiveringen är användarens: att radera ett
  spår är ett klick, att lägga till ett kräver namn, vågform och nivå.
  Ett bord, `starterProject()`, används av både boot-tillståndet och
  Songs-dialogens "Starter tracks" — ingen andra kopia av upplägget.
  **Fyra tomma tonspår fick första skärmen att spricka.** En tom bana öppnade
  på 28 halvtoner ≈ 321 px, så av fem spår syntes två. En tom bana har inget
  att anpassa sig till, så den returnerar nu `MIN_SPAN` direkt från mitt-C och
  hoppar över ±3-paddingen som finns för att ge *noter* luft: 185 px, fyra spår
  synliga.
  **Bugg 1: Patterns-knappen gjorde inget om ett tonspår var aktivt.**
  `insertPatternIntoRhythm()` arbetar på `state.activeTrack`, och knappens egen
  `stopPropagation()` hindrade rubrikens `setActive`. Osynligt när det enda
  spåret alltid var aktivt. Knappen aktiverar sitt eget spår nu.
  **Bugg 2, den allvarliga: första klicket i ett icke-aktivt spår hamnade fel.**
  Bägge Pen-hanterarna anropade `setActive(track)` *före* de läste sin rect —
  men `setActive` renderar om, vilket byter ut själva elementet hanteraren
  sitter på, så rect:en lästes från en frånkopplad nod och blev noll. Klicket
  landade där de råa skärmkoordinaterna råkade dela sig. Mätt: ett klick avsett
  för virveln på takt 1 lade en ride på takt 3; i en tonbana G#0 i stället för
  B4. Geometrin läses före aktiveringen nu.
  Det var trasigt hela tiden — men oåtkomligt medan en ny låt hade *ett* spår
  som alltid var aktivt. Det var också det som fick brusbuffert-testet att
  falla, vilket är hur jag hittade det.
  **Tre teststeg vilade på "första spåret är trumspåret"** och lagades att
  peka på rytmspåret efter *sort* i stället för position; två `> 1`-väntningar
  efter "Add track" hade blivit sanna redan vid boot och räknar nu +1; och
  Duty-testet asserterar numera både den handsatta och `STARTER_TRACKS` egen.
  **Två teststeg vilade dessutom på en tonhöjd de aldrig nämnde.** De klickade
  på en pixelposition och antog vad som hamnade där. När den tomma banan
  krympte flyttades tonen — och vibrato-steget föll. Det räknar nu ut väntat
  djup ur den frekvens appen faktiskt schemalade (50 cent = f·(2^(50/1200)−1)),
  vilket är exakt i stället för intervallet "någonstans mellan 5 och 40 Hz".
  Och vågformstestet: den gamla 3 dB-grinden höll bara för att en tom bana råkade
  lägga tonen på D5. Mätt på fyra tonhöjder är oscillatorformerna inom ~1,5 dB
  överallt, men **brus och ringmodulation driver upp till 4,4 dB** beroende på
  tonhöjd (brusloopen är 93 sampel vars fas mot enveloppen skiftar med
  `playbackRate`; ringmodens topp följer svävningen). Testet delar nu de två
  familjerna åt och redovisar mätningen. **Den slutsatsen var fel — se nästa
  punkt.**
- [x] **Pan per not.** `note.pan` (−1..1, **frånvarande = centrerat**, samma
  kontrakt som `hitVel`), en `StereoPannerNode` som `connectVoiceOutput()`
  lägger in *sist* före destinationen — så noten placeras inuti det spårets
  egen pan redan gjort, i stället för att slåss med den. Echo- och
  reverb-avtappningarna sitter kvar på noden *före* pannern med flit: en send
  är en send, så en hårt panorerad not släpar inte med sig sin egen svans
  tvärs över bilden.
  Vid centrum byggs **ingen nod alls**, samma "ingen nod när den är neutral"
  som en trumträff på full velocity — en låt som aldrig rört pan bygger exakt
  den graf den byggde förut. Att centrera i inspektorn *raderar* egenskapen i
  stället för att skriva 0, så filen växer inte heller.
  Reglaget ligger bredvid Velocity i notinspektorn, dubbelklick centrerar
  (som spårets egen pan-slider), och panoreringen står i notens aria-etikett
  eftersom rutnätet annars inte säger det.
  Testet verifierat mot två injicerade kontraktsbrott: en panner som alltid
  byggs (*"a centred note should add no panner, saw [0]"*) och en inspektor som
  sparar `pan: 0` i stället för att radera (*"re-centring should remove the
  property"*).
- [x] **Pan per trumträff.** `hit.pan` med exakt samma kontrakt som noternas
  (`hitPan()`, −1..1, frånvarande = centrerat) och samma reglage i
  träff-inspektorn. Går genom `scheduleDrum()` — den enda dispatchpunkten —
  som en `StereoPannerNode` framför destinationen, av samma skäl som velocity
  ligger där: de tio trumfunktionerna skriver var sin flerstegsenvelopp för
  hand, så att tråda igenom värdet vore tio chanser för samma sak att glida
  isär. Kedjan byggs baklänges från destinationen så pannern hamnar *sist*,
  där notens egen panner också sitter.
  Vid centrum *och* full velocity byggs ingen nod alls — en orörd låt bygger
  identisk graf. Kontrollerat: en träff med pan 0.6 och orörd velocity sparas
  som `{"start":6,"type":"kick","pan":0.6}`, alltså utan `vel`.
  Det här är den funktion som märks mest av de tre senaste: ett kit där allt
  sitter mitt i är det man oftast vill sprida.
- [x] **Mallarna panorerar kittet vid insättning.** `KIT_PAN` ger var och en
  av de tio delarna en plats i fältet — bas och virvel håller mitten
  eftersom de bär pulsen, hi-hat och ride öppnar åt höger, shaker, pukor och
  crash åt vänster. Medvetet *en tabell keyad på trumman*, inte ett `pan` på
  varje träff i varje mall: en hi-hat sitter åt sidan i varenda groove som
  har en, så per-träff-värden hade blivit tolv mallars kopior av samma
  siffror att hålla i takt. En mall får ändå skriva över med eget `pan` på
  en träff. `patternPan()` är enda stället det avgörs, så dialogens
  ▶-förhandslyssning och Insert inte kan säga emot varandra — förhandsvisningen
  läste tidigare `hitPan()` på den *författade* träffen, som inte har någon
  pan förrän tabellen applicerats. Kryssrutan "Spread the kit in stereo"
  (på som standard, kommas ihåg per webbläsare) stänger av det helt; av läggs
  allt rakt i mitten precis som förut. Inget skrivs vid centrum, så ett
  centrerat kit serialiseras exakt som tidigare. Måtten är avsiktligt
  återhållsamma — ett kit i ett rum, inte en pingpongeffekt.
- [x] **Voice pooling var avstängt av en kvarglömd debugrad** — `acquireVoice()`
  började med `return null; // TEST: pooling disabled`, så hela poolen var död
  kod och varje not allokerade egna noder. Hittat under pan-arbetet, eftersom
  pan måste veta om en not kan använda en poolad röst. Nu återinkopplad, med
  en riktig bugg åtgärdad på vägen: en röst frigavs vid `startAt + dur`, men
  `envelopeTimes()` lägger release-rampens *slut* exakt där, så
  `voiceGainFor()`:s `cancelScheduledValues(startAt)` råkade radera just den
  rampen och gainet hoppade från sustain rakt till tystnad istället för att
  rampa dit — ett klick vid varje par av noter som ligger kant i kant. Löst
  med `VOICE_RELEASE_PAD` (5 ms), vilket kostar på sin höjd en röst eller två
  per kanal. Mätt: 24 filter bar 117 noter i demolåtens första
  lookahead-fönster, mot 108 opoolat. Verifierat med ett eget steg i
  `verify.js` som mäter själva invarianten (flera notkällor kopplade till
  *samma* `BiquadFilterNode`) och inte en nodräkning — opoolat är förhållandet
  exakt 1:1, så testet kan inte passera av misstag.
- [x] **Neon Cathedral hade 2,6 dB mindre nivå än de andra exempellåtarna.**
  −3,54 dBFS mot ~−1 för resten. Jag hade skrivit att det var icke-linjärt att
  höja eftersom låtens egen kompressor äter påslaget — mätningen visar att det
  är nästan linjärt i det här intervallet:
  ```
  masterVol 0.26 -> topp 0.6649 (-3.54 dBFS)
  masterVol 0.32 -> topp 0.7825 (-2.13)
  masterVol 0.36 -> topp 0.8593 (-1.32)
  masterVol 0.40 -> topp 0.9316 (-0.62)
  ```
  Kompressionen syns som en svag avtagande lutning (topp/vol: 2,56 → 2,33),
  inte som en vägg. `masterVol` är nu **0.38**, kontrollerat med en egen
  rendering: topp 0.8959, **−0,96 dBFS, noll överstyrningar** — mitt i klungan
  (Froggy Hop 0.899, Popcorn 0.890, Deep Vacuum 0.898, Techno 0.903).
- [x] **"Brus och ringmodulation är inte nivålagda över tonhöjd" var fel
  läsning av min egen mätning.** Jag mätte *topp* och drog slutsatsen att
  nivån vandrade. Att mäta RMS bredvid toppen visar motsatsen:
  ```
            C5                    E4
  Square    peak .2234 rms .1186  peak .2266 rms .1188
  Noise     peak .2130 rms .0706  peak .1477 rms .0702
  Ring      peak .1659 rms .0581  peak .1806 rms .0600
  ```
  **Varje vågforms RMS är platt över registret** — alla tio inom 0,05 dB
  mellan C5 och E4 — medan toppen svänger upp till 4 dB. Det är crest factor,
  inte nivå: brusloopen är 93 sampel vars fas mot enveloppen skiftar med
  `playbackRate`, och ringmodens topp följer svävningen mellan bärvåg och
  modulator. Ljudstyrkan rörde sig aldrig.
  Och mätt mot square vid C5 är RMS-spridningen den som *måste* finnas när man
  nivålägger på topp, eftersom det är vad crest factor betyder (square 1,
  sinus 1,41): sine/FM −1,5, NES Tri −2,9, triangel −3,2, PWM/halvsinus −3,4,
  **brus −4,5**, sågtand −4,7, **ring −6,2** dB. Brus ligger mitt i klungan;
  ring är tystast med 1,5 dB. Ingen av dem är en avvikare som motiverar en
  ändring i ljudet.
  Alltså: **ingen kodändring i syntesen — mätningen sa att det inte fanns
  något att laga.** Testet mäter numera RMS i stället för topp, vilket är både
  tightare (bandet −7…+0,5 dB mot square) och stabilt över tonhöjd, plus ett
  löst toppband för headroom. Den ursprungliga bruggen — brusbufferten 5 dB
  för het — hade hamnat *över* square i RMS och fångas alltså fortfarande.
  Lärdomen är den gamla vanliga: toppspridning är inte nivåspridning, och jag
  skrev ner en slutsats innan jag hade mätt det som faktiskt avgjorde den.
- [x] **Genomgång av `DESIGN.md` och `README.md` mot koden — fjorton fel.**
  Uppföljning av emoji-städningen: om ikonografin hade legat kvar inaktuell,
  vad mer hade det? Sätten som gav utdelning var att räkna: varje
  `backtick`-identifierare i dokumenten kontrollerades mot källkoden (inga
  döda kvar), och varje antalsord (*four*, *five*, *six*) lästes om mot
  verkligheten. Det senare hittade nästan allt.
  **Antal som halkat efter när något lagts till:**
  - "The **six** buttons are sized `flex: 1 1 0`" — tio knappar, och det är
    ett CSS-grid med fem kolumner, inte flex.
  - FX-panelen: "**Five** groups", "all **five** groups", "the **four**
    `TRACK_FX_REGISTRY`-driven groups (fxSend/comp/crush/tremolo)", "all
    **four** FX-panel groups", "**All four** (Delay/Chorus/Reverb send, EQ,
    Compressor, Bitcrush, Tremolo)" — som dessutom räknade fel mot sin egen
    uppräkning — och "instead of **four** hand-written blocks". Det är sex
    grupper; `eq` och `vibrato` tillkom efter att texten skrevs.
  - "the **five** things a track contributes to a note's sound" — sex sedan
    PWM-svepet lades i `voice`-objektet.
  - Vibrato och Tremolo stod i fel ordning mot registret, i ett stycke som
    påstår att ordningen betyder något.
  - En mening om Bitcrush ("`0%` = full quality") hade hamnat sist i
    *Vibrato*-punkten.
  - "reapplies all **four** `TRACK_FX_REGISTRY` groups" vid undo — alla utom
    Vibrato, vars `apply` är en avsiktlig no-op.
  **Två som var direkt vilseledande:**
  - "`restoreTrackList()` ... (and resets automation/adsr)" — sedan #96
    rensar den alla elva glesa kartorna, vilket är hela poängen med den
    fixen.
  - "Mouse-driven editing ... `mousedown` → `mousemove`/`mouseup`". Alla sju
    namngivna drag-maskiner använder **pointer**-events. Kontrollerat en och
    en. Det är inte kosmetiskt: det är pointer-events som gör rutnätet
    redigerbart på en telefon, och en framtida redigerare som följde texten
    hade skrivit fel API. De `mousedown` som finns kvar är bara
    `stopPropagation()`-vakter.
  - `README`: "build a triad ... with **Add Major / Minor Chord**" — de
    knapparna finns inte; det är tio ackordlägen bakom en `▸ presets`-lucka.
  Samt `〰 Auto` / `E Env`, som namngav kontroller efter tecken glyferna
  ersatte — precis samma fel som punkten nedan, missat för att min
  emoji-sökning inte täckte U+3030.
- [x] **Dokumentationen beskrev fortfarande den gamla emoji-ikonografin — och
  koden gjorde det på ett ställe också.** `DESIGN.md` §A.1 påstod rakt ut
  "Iconography: emoji throughout (🎵 💾 📂 ⤓ ⛶ ✏️ 🧽 ✋ 🚩 🔍 ▾ ▸ ✕ ✨)", vilket
  motsade §A.14 två hundra rader längre ner som beskriver `GLYPHS` korrekt. Och
  genom alla tre dokumenten namngavs kontroller med tecken som inte finns kvar
  i gränssnittet — "✨ FX-panelen", "🎵 Songs-menyn", "🎛️ Master FX", "🥁-knappen",
  "💾 / 📂", "⧉ Repeat", "☰-menyn". En läsare som letar efter dem hittar ingenting.
  **Genomsökningen hittade två riktiga fel i koden:**
  1. **Export WAV tappade sin ikon efter första exporten.** Knappens
     upptagen-läge skrevs innan glyph-systemet fanns och gjorde
     `btn.textContent = '⏳'` — vilket raderar `<svg>`-barnet — och återställde
     sedan bara texten. Mätt i webbläsaren: `svgs: 1` före exporten, `svgs: 0`
     efter, resten av sessionen. Dessutom en fullfärgs-emoji på en kontroll,
     alltså precis det beslut §A.14 säger att appen tagit. Går genom
     `setGlyphLabel()` nu och säger "Rendering…" i klartext.
  2. **Hjälprutan namngav `⧉ Repeat`**, men knappen visar `repeat`-glyfen och
     texten "Repeat".
  Ikon-revisionen i `verify.js` kunde inte se nummer 1: den granskar knappar i
  vila och körs innan något exporterats. Nytt påstående i vågformssteget, som
  ändå kör tio WAV-exporter, om att knappen kommer tillbaka ur sitt
  upptagen-läge med både svg och etikett i behåll.
  Kvar med flit: `↝`/`⌒`/`♪` på noter (märken på rutnätsobjekt, inte kontroller)
  och `🎵` i README:ns rubrik, som inte utger sig för att vara någon knapp.

- [x] **Anslagsstyrkan hörs som klang, inte bara som nivå** — en träff under
  full styrka får nu ett lågpass efter sin `GainNode` i `scheduleDrum()`,
  med brytfrekvensen `velocityCutoff()` mappad från 0.1–1 på 900 Hz–18 kHz
  **exponentiellt**: ljusstyrka uppfattas i förhållanden, så en linjär
  svepning hade lagt större delen av sin resa där örat inte skiljer stegen
  åt. En riktig trumma som slås mjukt ger mindre av det vassa toppregistret
  också, inte bara mindre av allt — velocity som bara skalade gain lät som
  ett sample nedskruvat, vilket är hur en maskin låter och inte hur en
  trummis låter. Ett filter i dispatch-punkten gör det för alla tio ljuden;
  alternativet var att redigera tio handskrivna envelopekurvor, alltså tio
  chanser för samma faktor att glida isär (samma skäl som `vel`/`pan` redan
  ligger där). **Vid full styrka byggs ingen nod alls** — samma
  "frånvaro betyder neutral" som gainsteget bredvid, så en orörd låt bygger
  exakt samma graf som förr. Att `verify.js` kan peka ut just det här filtret
  entydigt är ingen slump: ingen av de tio funktionerna bygger ett lågpass
  (de använder bandpass och högpass), så ett lågpass som skapas medan en
  träff spelas *är* velocity-filtret.

- [x] **Tre trumkit att välja mellan** — `DRUM_KITS` med `retro` (default),
  `eighties` och `acoustic`. Varje rad är ett vanligt objekt med de
  frekvenser, decays och nivåer de tio schemaläggarna läser; funktionerna
  tar nu `(startAt, destGain, kit)` och läser `kit.snare.noiseDecay` där de
  förr bar siffran inbakad. **`retro` bär exakt de tidigare inbakade
  siffrorna**, så att defaultljudet är oförändrat är en konstruktion och
  inte en bedömning på gehör. Ett nytt kit är därmed en tabellrad, inte en
  elfte syntesväg — och eftersom det är samma tio pladdar, samma rader,
  samma mönster och samma träffar byter man kit utan att röra en enda not.
  Valet är per rytmspår (`state.kit`, i `SPARSE_TRACK_MAPS`, så
  spara/ladda/ångra/ta-bort-spår följde med gratis) och följer samma
  **frånvaro betyder default**: en låt skriven innan kiten fanns har ingen
  `kit`-nyckel och laddas som retro, vilket är vad den skrevs som.
  Kit-id:t trädas genom `scheduleDrum(..., kitId)` från varje anropsställe
  istället för att läsas ur `state` inne i schemaläggarna, så offline-render
  och mönsterdialogens förhandslyssning löser upp det likadant som
  uppspelningen.
  Vad siffrorna faktiskt köper: 80-talskitet är den gatade virveln
  (brusdecay 0.34 mot retros 0.09), en crash som ringer 1.6 s och en bredare
  clap; det akustiska är en lägre och långsammare bastrumma (110→48 Hz över
  0.05 s) och en virvel med mer skinn än fräs.
  Två saker som inte var uppenbara i förväg:
  1. **Tre schemaläggare måste börja sätta `src.loop`.** Brusbuffertarna är
     0.1 s respektive 0.9 s långa; en 80-tals-crash på 1.6 s tystnade mitt i
     svansen tills källan loopade.
  2. **Väljaren ärvde `.adsr-select` och stal Duty-stegets selektor.**
     `verify.js` räknar `.adsr-select` för att slå fast att Duty *bara* visas
     på ett square-spår — och rytmspåret finns alltid, så räkningen blev 1
     istället för 0 och steget föll. Precis den fällan `CLAUDE.md` varnar för:
     en global selektor i en app där ett laddat projekt har flera spår.
     Först scopades stegets fyra selektorer med `:not(.th-kit-select)`; när
     väljaren sedan fick egen styling togs `adsr-select` bort helt och
     scopningen kunde tas bort igen. Att dela klassen *var* felet.
  3. **Verify-steget gick igenom mot medvetet trasig kod.** Med felet inlagt
     (`scheduleDrum` ignorerar kit-id:t och kör alltid default) rapporterade
     körningen ändå "All checks passed". Orsaken: steget ritade en *ny* träff
     per kit, och det andra klicket landade i rutan det första hade fyllt — så
     det tog bort träffen istället för att lägga en. Den ena inspelningen blev
     alltså tystnad, arrayerna skilde sig åt, och påståendet var sant av fel
     skäl. Nu ritas en träff som sedan förhandslyssnas om under vardera kitet,
     och steget kräver *lika många* filter i båda körningarna innan det kräver
     olika värden — det är den likhetskravet som stänger dörren för "den ena
     lät inte alls". Mot samma injicerade fel faller det nu på
     `both runs saw [1800]`, retro-virvelns brusfrekvens.
  4. **Kontrollen gick inte att hitta.** Den fungerade, sparades och lät
     rätt — men rapporterades som saknad. Den låg som en halvbred `<select>`
     under rubriken **OSC** på ett spår som inte har någon oscillator, medan
     ett tonalt spårs vågformsväljare fyller hela kolumnen i samma läge.
     Rubriken säger **Kit** på rytmspår nu, och väljaren sitter i samma ruta
     med samma bredd. Steget mäter båda: att rubriken är `Kit` och att
     väljarens bredd ligger inom en glyfbredd från vågformsväljarens. Ett
     verify-steg som bara frågar "finns kontrollen i DOM:en?" hade svarat ja
     hela tiden — det var precis vad det gjorde.
  6. **Full bredd räckte inte heller.** Kontrollen gick att hitta, men var
     fortfarande en `<select>` bland fyra spår som alla visar sin vågforms
     egen form — rytmspåret såg ut att ha en sämre kontroll än de andra, och
     de tre kiten gick bara att skilja åt genom att läsa deras namn. Ett
     `<option>` kan inte bära en SVG, vilket är exakt samma skäl som
     vågformsväljaren en gång slutade vara en `<select>`. Nu *är* det samma
     väljare: ett spår har en vågform eller ett kit och aldrig båda, så de
     delar trigger, styling, `oscPickerOpen` och ljusstängningen, och
     `renderFloatingLayer()` väljer lista utifrån spårets typ. Varje kit
     namnger sin glyf i sin egen `DRUM_KITS`-rad, så ett nytt kit är fortsatt
     *en* rad, bild inkluderad. Glyferna ritar avklingningens form — smal
     spik, svans kapad av en lodrät vägg, lång mjuk uttoning — över samma
     baslinje och samma anslagsstreck, eftersom det är det som faktiskt
     skiljer raderna åt.
  7. **Fem steg dog av en ändring som inte rörde dem.** `verify.js` letade upp
     rytmspåret som "spåret utan vågformsknapp" — arton ställen som slöt sig
     till spårtypen ur en kontroll som råkade sitta på det ena och inte det
     andra. I samma sekund som kit-väljaren tog över den knappen matchade
     uttrycket ingenting, och fem steg timade ut mot kod som fungerade.
     `.track` bär `data-kind="pitch"`/`"rhythm"` nu, och allt som behöver
     skilja dem åt läser det. Ett av de arton ställena var värre än en timeout:
     `const tonal = ... .querySelector('.th-osc-trigger')` hade tyst blivit
     `true` för rytmspår och vänt ett riktigt påstående utan att falla.
  8. **Sparfilen var bara halvtestad.** Steget kollade autosave-utkastet och
     inte `Spara .json`. De går genom samma `currentSongData()` i dag — vilket
     är precis skälet att nagla fast det: den gång de gled isär skrevs en
     per-spårsinställning till varje fil och slängdes tyst vid laddning, utan
     att något sa ifrån. Steget sparar nu genom appens egen knapp, fångar det
     som lämnas till `Blob`, laddar om till ett tomt läge och matar tillbaka
     exakt den filen genom den riktiga `<input type=file>`. Mot ett injicerat
     fel där raden som läser `data.kit` är borttagen faller det på
     "the saved kit should come back when the file is loaded".
     Värt att notera: ett spår på retro skriver `"kit": {}` — default lagras
     inte, samma frånvaro-betyder-default som resten, så en fil från före
     kiten är oförändrad.
  9. **Ett testartefakt som såg ut som en bugg.** Skärmbildsskriptet
     scrollade fram rytmspåret och klickade på triggern i samma
     `Runtime.evaluate` — menyn öppnades aldrig. Orsaken var inte appen:
     `.daw`-scroll är ljusstängning, och scroll-eventet landar asynkront,
     alltså efter klicket. Med scrollen och klicket åtskilda öppnas den. Värt
     att minnas nästa gång något "inte går att öppna" i ett drivet test.
  5. **Mobilsteget var flakigt (två fall på fyra körningar).** Det läser
     `scrollHeight > clientHeight` direkt efter
     `Emulation.setDeviceMetricsOverride` — men storleksändringen utförs av
     webbläsaren, inte av att anropet returnerar, så avläsningen kunde landa
     före omflödet. Väntar på villkoret nu istället för att läsa en gång.
     Beteendet under test var aldrig trasigt; steget var det.
- [x] **Utrullningen flyttad från Actions till grenen** — GitHub Pages serverar
  repo-roten direkt från `main` (Source: *Deploy from a branch*, `/ (root)`),
  och `.github/workflows/pages.yml` är borta.
  Bakgrunden: tre merger i rad slutade nå den publika sajten. Byggstegen
  lyckades varje gång på under en sekund vardera — det var `deploy-pages@v4`
  som pollade `deployment_queued` i tio minuter och gav upp:
  ```
  Current status: deployment_queued
  ##[error]Timeout reached, aborting!
  ```
  Sedan slutade Actions skapa körningar helt: en merge till `main` gav ingen
  körning alls, där varje tidigare push fått sin inom sekunder. Utrullningen
  stod därmed kvar på en commit som var tre merger gammal, och en efterfrågad
  funktion såg ut att saknas i appen fastän den fanns i koden — felsökningen
  började i UI:t och borde ha börjat i deployen.
  Poängen med att ta bort workflowen är att den inte gjorde något: sajten är
  statisk utan byggsteg, så workflowen packade repo-roten som en artefakt och
  bad Pages publicera den — exakt vad en grenutrullning gör, fast med en
  runner och en kö emellan som kan gå sönder av egen kraft. `.nojekyll` fanns
  redan och är det som får Pages att servera filerna orörda, vilket är hela
  anledningen till att grenläget duger här.
  **Vad jag inte kan verifiera härifrån:** sandlådans nätverkspolicy blockerar
  `ruperto72.github.io` (403 från egress-proxyn, för både curl och WebFetch),
  så "utrullningen rapporterar lyckad" är allt jag kan belägga — inte att rätt
  bytes serveras.

- [x] **Granskning av verify.js egna påståenden — och varför den fick avbrytas
  som planerad.** Utgångspunkten: fem steg hade under dagen visat sig påstå
  mindre än de såg ut att göra, varje gång upptäckt genom injektion och aldrig
  genom läsning. Alltså en systematisk genomgång av de 61 äldre stegen.
  **Två fynd utan att köra något.** Två av 67 steg hade noll `throw`. Det ena,
  `adds a track via the menu and undoes it`, ångrade aldrig något — halva det
  steget hade aldrig testats och namnet ljög. Det andra visade sig vara i sin
  ordning, eftersom dess `waitFor`-satser *är* påståenden (en timeout fäller
  steget). Att sortera på antal påståenden per rad är billigt och pekar rätt.
  **Ett fynd med injektion.** `Rhythm: placing a hit keeps the other rows in
  that column` fångade inte buggen den finns till för — `hitsConflict` som
  slutar bry sig om trumtyp, alltså exakt det fel som en gång inträffade.
  Beviskedjan var lärorik: stegets *egen sekvens* körd från en ren sida föll
  som den skulle, medan samma steg inne i sviten gick igenom. Skillnaden är
  ärvt tillstånd — påståendena var **antal**, och aritmetiken kan gå ihop av
  fel skäl beroende på vad tidigare steg lämnat i lanen. Steget påstår identitet
  nu ("den här takten och det här slaget håller en Kick *och* en Snare"),
  grupperat ur etiketterna; pixelgeometri provades först och dög inte.
  **Och så det som stoppade metoden.** Batchning av injektioner är inte
  giltigt i den här sviten. Samma trasiga `hitsConflict`:
  - med **fem** injektioner i samma körning: `Rhythm: pasting`,
    `Adding a track does not carry...` och `Rhythm patterns` — **gröna**.
  - med **en** injektion: samma tre steg — **röda**.
  Samma bugg, samma kod, motsatt utfall, beroende bara på vad *annat* som var
  injicerat. Batchning kan alltså **dölja** fel, vilket är den farliga
  riktningen. Orsaken är att stegen är kopplade genom appens tillstånd: bara
  **16 av 67** börjar med en omladdning, 51 ärver vad föregående steg lämnade.
  Samma koppling förklarar tre andra saker från samma dag: att fixen av
  undo-steget fällde sina två grannar, att en omladdning i rytmsteget fällde
  två *andra* steg, och sannolikt en del av den "oförklarade" flakigheten
  under renderarbetet.
  **Vad som gäller härnäst:** att gå igenom 61 steg en injektion i taget är
  giltigt men kostar omkring tio timmars maskintid, och svaren gäller ändå bara
  den stegordning som råkar finnas. Billigare och mer värt: göra stegen
  oberoende först — varje steg etablerar sina egna förutsättningar — varefter
  batchning blir giltig, sviten slutar vara ordningsberoende, och granskningen
  kan göras på en handfull körningar.
  Selen (`audit-harness.js`, i scratch) hade själv två fel som måste lagas
  innan den gick att lita på: den matchade `FAIL`-rader fram till första kolon,
  och stegnamn innehåller kolon, så varje tillskrivning blev fel; och en körning
  som ströps rapporterade de 30 steg den aldrig nådde som svaga.

## Spårhantering

- [x] **Omordning av spår** — små ▲/▼-knappar i varje tonspårs header
  (`moveTrack()`) byter plats på spåret med sin granne i `state.trackList`.
  Rytmspåret ligger alltid sist och kan varken flyttas eller flyttas förbi
  (samma invariant som `addTrack()` redan höll), så det får inga
  omordningsknappar alls. Ordningen sparas/laddas som vanligt eftersom den
  bara är `state.trackList`s ordning.
- [x] **Sparade instrument-presets** — en 🎚-knapp per tonspår öppnar en
  dialog (`preset-dialog`, samma list-mönster som låtbiblioteket) där man
  kan spara spårets nuvarande vågform + ADSR-envelope under ett namn och
  senare applicera det namngivna presetet på vilket tonspår som helst, i
  vilken låt som helst. Sparas i `localStorage`
  (`music-studio-instrument-presets`), oberoende av enskilda låtar.

## Interaktion / touch

- [x] **Not-redigering porterad till Pointer Events** — alla drag-gester
  (`startMoveNote`, `startResize`, `startMoveHit`, `startMarquee`,
  `startScrub`, `startLoopDrag`, `startAutomationDrag`) använder nu
  `pointerdown`/`pointermove`/`pointerup` istället för mus-events, samma
  mönster som scrollbaren redan hade. Varje drag filtrerar inkommande
  `pointermove`/`pointerup` på `event.pointerId` så två samtidiga
  pekpunkter (multi-touch) inte kan störa varandras drag. `touch-action:
  none` lades till på de små, alltid-drag-avsedda ytorna (`.note`,
  `.note .handle`, `.hit`, `.automation-point`, `.playhead-grip`,
  `.loop-handle`, `.ruler-cell`) så webbläsarens inbyggda pan/scroll inte
  konkurrerar med draget på pekskärm/penna — medvetet INTE på `.lane`
  (griden i sig), eftersom marquee-drag där bara är aktivt i
  grab-verktyget och en bredare `touch-action:none` hade blockerat
  vanlig touch-scroll över griden i penn-läget.
- [x] **Svänggrad (swing)** — en Swing-reglage (0-75%) i masterraden
  (`state.swing`/`swingOffsetCols()`) fördröjer den obetonade 8:e-delen
  i varje slag mot en trioltoning vid högre värden, tillämpat vid
  uppspelning/WAV-export utan att flytta noterna i pianorullen. Gäller
  bara enkla taktarter (slag = 2 åttondelar) och bara noter/hits som
  ligger exakt på 8:e-delsgriden — finare underindelningar (16-delar,
  trioler) berörs inte. Grid snappar fortfarande strikt (1/4, 1/8, 1/16,
  triol) — det är bara uppspelningstajmingen som sväng-fördröjs, inte
  var noterna hamnar i redigeringsgriden.
- [x] **Inspelning från datortangentbordet + metronom** — varje spårhuvud har
  nu en **R**-knapp (record-arm; ett spår i taget, eftersom det finns ett
  tangentbord — att armera ett annat flyttar armeringen), och transporten
  har en **Record**-knapp och en **Metronom**-växel. Record ger en takt
  förräkning (klick oavsett om metronomen är på — du bad om att spela in,
  alltså får du takten du spelar mot) och rullar sedan transporten med
  inspelning igång. Tangentlayouten är tracker-stil: `Z S X D C V…` är den
  lägre oktaven med svarta tangenter på raden ovanför, `Q 2 W 3…` oktaven
  upp, `[`/`]` byter oktav. På ett *rytmspår* spelar samma rad kittet
  istället (`Z` kick … `/` ride). Mappningen går på `event.code`, inte
  `event.key`, så layouten är positionell och funkar på ett svenskt
  tangentbord. Varje tangent låter direkt genom det armerade spårets egen
  kanal, så det man hör medan man spelar är den vågform/envelope/FX noten
  kommer att få; under inspelning committas noten vid key-up med längden
  tangenten hölls (minst ett gridsteg) via samma `clearOverlaps()`/
  `hitsConflict()` som allt annat placerande. Metronomen ligger medvetet på
  en egen `metroGain` rakt till `ctx.destination`, utanför masterbussen, och
  `renderSongToWav()` anropar aldrig `scheduleMetronomeForChunk()` — ett
  klick kan alltså inte hamna i en exporterad WAV. `state.recTrack`/
  `state.metronome` är redigerartillstånd, inte låtdata: sparas aldrig i
  filen och ligger inte i ångra-historiken (metronomen kommas ihåg per
  webbläsare i `localStorage`). Verifierat med ett nytt steg i `verify.js`.
- [x] **Steginmatning** — med ett armerat spår och *stillastående* transport
  skriver samma tangenter in i låten ett steg i taget: varje tangent lägger
  en not vid uppspelningshuvudet och flyttar det ett gridsteg framåt, så man
  kan skriva ut en stämma i sin egen takt istället för att spela den i tid.
  Tangenter som trycks samtidigt blir ett ackord på *en* kolumn och huvudet
  flyttas en gång (markören är en enda `stepAnchor` som första tangenten i
  gruppen sätter och `endStepIfDone()` flyttar först när sista släpps —
  annars hade ett ackord stavats ut som en arpeggio). En stegad not
  committas vid key-*down* med fast enstegslängd: utan klocka kan det inte
  betyda något hur länge man håller tangenten. `←`/`→` flyttar markören
  (`→` lämnar en paus) och `Backspace` går tillbaka ett steg och rensar det,
  med markören kvar där så nästa tangent fyller luckan. `setStepPlayhead()`
  använder `quant()` och inte `seekTo()`:s `Math.round()` — att runda
  uppspelningshuvudet till hela åttondelar hade slängt vartannat steg
  tillbaka på föregående vid 1/16-grid eller trioler. Gäller bara när
  *ingenting* rullar: vanlig Play med armerat spår betyder "lyssna", inte
  "skriv in i låten". Allt annonseras via `announce()`, för det är den här
  delen — inte realtidstagningen — som gör komponerande utan pekdon möjligt,
  och den är värdelös om man inte hör vad som hamnade. Att armera aktiverar
  också spåret, så verktyg och inspektor jobbar på samma spår man skriver i.
  Verifierat med ett eget steg i `verify.js`.

## Lagring / delning

- [x] **Granskning av exempellåtarna, inlagd som första steget i `verify.js`.**
  Efter #96 låg frågan kvar om de sju medföljande låtarna själva bar på skräp.
  De gjorde inte det — alla sju rena, och en körning i webbläsaren där de
  laddades i följd gav exakt matchning mot filerna i alla elva
  inställningskartorna.
  **"0 problem" är dock precis det resultat man inte ska lita på**, så
  granskningen kördes mot en avsiktligt trasig kopia först: okänd trumma,
  `vel: 1` (samma sak som ingen vel alls, alltså dödvikt), träffar efter
  låtens slut, `adsr` utan `release` (hela posten tappas vid laddning),
  tonal-inställning på ett rytmspår, spår-id som inte finns i låten,
  duty utanför de fyra som väljaren erbjuder, EQ/pan utanför sina intervall,
  okänd vågform, automation på en parameter som inte finns, `masterEQ`
  utanför ±12 dB, saknad `masterVol`, och `index.json` kontra filerna på disk
  åt bägge håll. Alla fjorton smällde.
  Två saker som gör att den inte kan ruttna: konstanterna (`WAVEFORMS`,
  `RHYTHM_ROWS`, `DUTY_VALUES`, `AUTOMATION_PARAMS`, `SPARSE_TRACK_MAPS`,
  `TRACK_FX_REGISTRY`s min/max) **läses ur `index.html`** i stället för att
  skrivas av — samma drift-problem som punkten nedan handlar om — och en
  extraktion som slutar matcha **kastar** i stället för att ge en tom lista.
  Verifierat: döp om `SPARSE_TRACK_MAPS` i en kopia och granskningen säger
  *"could not read SPARSE_TRACK_MAPS out of index.html — the audit would pass
  vacuously"* i stället för att glatt godkänna allt.
  Ligger först i sviten, och är enda steget som inte startar någon webbläsare:
  en trasig exempellåt går ut till alla som öppnar Songs-menyn, och att få veta
  det ska kosta sekunder, inte de tretton minuter resten av körningen tar.
- [x] **Spårinställningar sparades och lästes in fel — en lista i stället för
  sex handskrivna.** Frågan var enkel ("sparas allt i master och spåren?") och
  svaret visade sig vara *nästan*. Genomgången av `currentSongData()` mot
  `applySavedMix()` gav två fel, det andra värre än det första:
  1. **Duty sparades men lästes aldrig tillbaka.** `data.duty` förekom på
     exakt ett ställe i hela `index.html` — i `restoreSnapshot()`. Alltså
     bevarade undo/redo pulsbredden, men att ladda en sparad låt gjorde det
     inte. Verifierat i webbläsaren: sätt 25 %, spara, ladda om, ladda in →
     tillbaka på Square 50 %. Duty är den enda spårinställningen som är ett
     rent tal i stället för ett objekt, vilket är precis därför den inte åkte
     med i någon delad loop (`TRACK_FX_REGISTRY` hanterar bara objekten).
  2. **Låt A:s inställningar läckte in i låt B.** `restoreTrackList()`
     nollställde `automation` och `adsr` — men inte `filter`, `fm`, `fxSend`,
     `comp`, `crush`, `tremolo`, `vibrato`, `duty` eller `eq`. Och
     `applySavedMix()` *sätter* bara det filen innehåller, den rensar aldrig.
     Alltså överlevde allt det på varje spår-id de två låtarna delade — och
     **varje låt har ett `rhythm`**. Mätt: ladda Neon Cathedral, ladda sedan
     Techno, läs ut vad state faktiskt innehåller och jämför mot
     `techno.json`:
     ```
     fxSend  -> ["pad","lead","brass","bass","rhythm","perc"]
     comp    -> ["brass","bass","rhythm"]
     crush   -> ["lead","rhythm"]
     tremolo -> ["pad"]
     filter  -> ["pad","lead","brass","bass"]
     fm      -> ["brass"]
     ```
     Technos trumspår ärvde alltså Neon Cathedrals kompressor och crush, och
     dess lead/bas ärvde filter. Hörbart, inte teoretiskt.
  Samma lista fanns handskriven på sex ställen och fyra hade drivit isär:
  `restoreTrackList()` rensade två av elva, `createNewSong()` nio (glömde
  `filter` och `fm`), `removeTrack()` tio (glömde `filter`) och
  `applySavedMix()` läste tio (aldrig `duty`). Nu finns `SPARSE_TRACK_MAPS`
  och alla sex går igenom den; `autosave()` skriver `currentSongData()` självt
  i stället för en andra kopia av fältlistan.
  Två nya teststeg, bägge verifierade mot orörd kod: nyckelmängderna efter
  Neon Cathedral → Techno måste vara exakt filens (*"state.fxSend after
  loading Techno is [...]"*), och en Duty måste överleva spara → ladda om →
  ladda in. Det första steget asserterar dessutom **först** att Neon Cathedral
  faktiskt *har* comp och filter — annars hade "inga läckor" varit sant av fel
  skäl på en tom mängd.
  Ett tredje fel dök upp på köpet: velocity-steget letade upp autosave-nyckeln
  som "första nyckeln vars värde innehåller `trackList`". Så fort Duty-steget
  sparade en låt matchade den nyckeln först, en nivå djupare, och steget föll.
  Letar efter `autosave` i nyckelnamnet nu.
- [x] **Sidan startar alltid tomt, inte med en fråga eller Froggy Hop** —
  tidigare frågade sidan vid varje omladdning "Found an unsaved draft...
  Restore it?" (om ett autosave-utkast fanns) eller laddade annars
  spelets demo-låt (`js/song-data.js`s `TRACKS`/`RHYTHM_TRACKS`, via
  `gameDefaults()`) tyst. Efter feedback om att frågan blivit ett
  irritationsmoment vid varje omladdning (autosave triggar på varje
  redigering, så frågan kom nästan alltid) tar sidan nu alltid emot ett
  tomt projekt (bara Rhythm-spåret) direkt — `state`s startvärden själva,
  inget separat steg efter. `autosave()` fortsätter spara i bakgrunden
  som ett skydd mot en kraschad flik, men läses aldrig tillbaka
  automatiskt (`loadAutosaveIfPresent()` och hela bekräftelsedialogen är
  borttagna); ett gammalt utkast ligger kvar oanvänt i `localStorage`
  tills det skrivs över av nästa redigering. Låtval sker istället
  explicit via 🎵 Songs-menyn — Froggy Hop finns kvar där precis som
  innan (`songs/froggy-hop.json`, en separat, mer fullständig fil än
  `js/song-data.js`s råa exportformat). Eftersom `gameDefaults()` bara
  användes för att bygga det startvärde som nu ändå alltid skrivs över
  direkt, togs den och dess enda anropspunkt (`_gd`) samt den nu oanvända
  `TRACKS`/`RHYTHM_TRACKS`-importen bort — `index.html` importerar bara
  `TEMPO_BPM` från `js/song-data.js` numera.
- [x] **Projektnamnet flyttat från ☰-menyn till Master-strippen** — efter
  feedback: "Master-spåret innehåller ju all låt information redan. Så om
  vi bara ser till att namnet syns i master-listen." ☰-menyns
  `.file-menu-info`-block (Song/Tempo/Meter/Length/Tracks, en ren
  read-only sammanfattning av kontroller som redan låg live i
  Master-strippen — `updateSongInfo()`) togs bort helt, precis som
  efterfrågat ("plocka bort all denna information från meny"). Låtnamnet
  (`#song-name-display`) flyttades in i Master-strippens `.mstrip-body`
  som en egen cell — samma `renameSong()`-klick-för-att-döpa-om som förut,
  bara ny plats. Kravet "kollapsat tillstånd är namnet ej editerbart, i
  expanderat ska man kunna ändra namnet" löstes utan ny logik: elementet i
  `.mstrip-body` (klickbart, med ✎-ikon) döljs redan av befintlig CSS när
  strippen är kollapsad (`#master-track.collapsed .mstrip-body { display:
  none }`), så ett andra, rent textuellt `#mstrip-song-name`-`<span>`
  lades till i `.mstrip-collapsed-label` (som redan bara syns när
  strippen ÄR kollapsad) — samma `state.songName`, två element som CSS
  redan växlade mellan, `updateSongNameUI()` uppdaterar båda. Hjälptexten
  uppdaterades på tre ställen för att peka på nya platsen.
- [x] **Spara/exportera väljer numera mapp via webbläsarens riktiga
  filväljare, inte alltid Downloads.** Spara fil, Export MIDI, Export WAV
  och Läs in fil försöker `showSaveFilePicker`/`showOpenFilePicker`
  (Chrome/Edge) innan de faller tillbaka till den gamla
  `<a download>`/dolda `<input>`-vägen — Firefox/Safari saknar API:et helt,
  och ett anrop utan äkta user-gesture (t.ex. `verify.js`s syntetiska klick
  via `Runtime.evaluate`) kastar `SecurityError` och faller tillbaka
  likadant, vilket är precis vad som gör att befintliga verify-steg
  fortsatte fungera oförändrade. Alla fyra delar samma picker-`id`
  (`music-studio-project`) — det är det som får webbläsaren att minnas
  *en* mapp mellan dem i stället för en senast-använd-plats per filtyp.
  `AbortError` (användaren ångrade sig) fångas tyst; alla andra fel faller
  tillbaka till nedladdning i stället för att visa en alert.
  **Kodexport fick också en Kopiera- och en Stäng-knapp**
  (`#export-box-toolbar`) ovanför textrutan — TODO-punkten "Kodexport
  kräver manuell copy" är därmed löst. `navigator.clipboard.writeText()`
  med fallback till `document.execCommand('copy')` när Clipboard API
  saknas eller nekas (t.ex. ett odokument-fokuserat headless-fönster, där
  `readText()`/`writeText()` kastar "Document is not focused" — uppmätt i
  verify.js:s egen körning).

## Dokumentationsskuld

- [x] **Spårhuvudets redesign är ikappskriven.** PR #111 och de två
  FX-omgångarna efter den byggde om spårhuvudet, vågformsväljaren, mastern
  och Envelope-raden utan att röra arkitekturdokumenten, så `DESIGN.md` och
  `CLAUDE.md` beskrev en app som inte längre fanns. Nu stämmer de igen:
  - **Spårhuvudet** (A.2/A.4): 260px, identitetsrad plus tre rubricerade
    sektioner — Osc / Inserts / Output — i stället för en orubricerad
    lodrät stapel i en 200px-kolumn.
  - **Vågformsväljaren** (A.4/A.13): en triggerknapp som öppnar en flytande
    listbox, inte längre en `role="radiogroup"` med tio knappar. Specen
    (`docs/superpowers/specs/2026-07-29-track-header-redesign.md` §3) föreslog
    en vanlig `<select>`; den provades och ratades — en `<option>` kan inte
    bära en SVG, och att *se* vågformen var hela poängen med knapparna den
    skulle ersätta. Dokumentet beskriver nu vad som byggdes, inte vad som
    föreslogs.
  - **Den flytande lagren** var odokumenterad helt och hållet, trots att den
    är svaret på en riktig bugg: `.daw` har `overflow-x: auto`, vilket
    beräknar `overflow-y: auto` också och klipper allt som sticker ut ur
    dess box — ingen z-index kan upphäva en förfaders overflow-klippning.
    Därför portal-renderas menyerna till `#floating-layer` på `body`-nivå.
    Med i dokumentationen nu: att passet måste köra *efter* `renderTracks()`
    (den letar upp sina triggers i den DOM som just byggts) och att
    `.daw`-scroll bara stänger på **lodrät** rörelse — att stänga på bägge
    axlarna slog till vid `followPlayhead()`s autoscroll och avbröt
    pågående rattdrag mitt i uppspelningen.
  - **Master FX** (A.10): fem chips med flytande popovers och
    `MASTER_FX_REGISTRY`, med två avsiktliga skillnader mot ett spårs chips
    (fasta — ingen `+`, inget ✕, ingen bokstav; och dämpade-när-neutrala i
    stället för bypass, med sidechain som enda undantag eftersom dess
    duckning är ett av/på och inte en ratt som vilar på noll).
  - **Envelope & Filter** (A.8): hela ord med egna ikoner i rubricerade
    grupper, i stället för sju bara bokstäver med betydelsen enbart i en
    `title`. Ring-gruppen fanns inte i dokumentet alls.
  - Dessutom: `SPARSE_TRACK_MAPS` är tolv poster, inte elva (`activeFx`
    tillkom), `render()`-pipelinen hade kvar ett `fxSendOpen` som inte finns
    längre, och hjälpdialogen beskrev FX-knappen, tio vågformsknappar och en
    rad masterreglage som alla är borta.
- [x] **Hjälpen är inte längre en modal — den är sin egen sida,
  `help.html`.** Den gamla `<dialog id="help-dialog">` blockerade resten
  av appen medan den var öppen, vilket gjorde den odugbar att ha uppe
  bredvid redigeraren i en egen flik (efterfrågat). ☰-menyns Help-knapp
  öppnar nu `help.html` via `window.open(..., '_blank')` i stället för
  `showModal()`; dialogens hela markup och dedikerade CSS (`.help-body`,
  `.help-ico`, `.kbd-grid`, `kbd`) är borta ur `index.html` — `.help-head`
  fick vara kvar, den delas med Songs-/Preset-/Pattern-dialogerna.
  Sidan bär samma innehåll, omstrukturerat bakom en sticky
  innehållsförteckning, med en ny numrerad "Getting started"-genomgång
  överst och sju skärmdumpar (fyra nya, riktade via en `shots.js` utökad
  med ett `--only`-flagg, plus de tre README redan använde).
  **Versionsnumret läses fortfarande bara på ett ställe.** `help.html` har
  ingen egen kopia av `APP_VERSION` — den hämtar `index.html`s källkod med
  `fetch()` och läser ut konstanten med samma regex `verify.js` redan
  använde för sin egen kontroll, i stället för att bära ett tal som kan
  glida isär från originalet. (Posten ovanför om `APP_VERSION` säger
  fortfarande "Help-dialogens sista rad" — det var sant när det skrevs;
  numera är det den här sidans sidfot.)
  `help.html` och dess bilder ligger nu i PWA-precachen (`sw.js`), så
  guiden fungerar offline också.

## Kvalitet

- [x] **Appen har en egen version, `APP_VERSION`.** Den fanns inte förut —
  ingen `package.json`, inget `version` i manifestet, ingen sträng i
  `index.html`. Nu en konstant, visad på Help-dialogens sista rad, ifylld av
  samma boot-pass som fyller glyferna så att strängen bara står skriven på ett
  ställe.
  **Varför den behövs:** appen installeras som PWA och uppdaterar sig i
  bakgrunden, så "ladda om och se" är inte ett sätt att ta reda på vad man
  kör. Det är den enda fråga en versionssträng här faktiskt svarar på.
  **Startvärdet är ett antagande, inte ett fynd:** repot hade ingen version
  att räkna upp, så den utbyggda, driftsatta appen räknas som 1.0.0 och
  patchbumpen landar på **1.0.1**. En rad att ändra om ett annat startvärde
  vore ärligare.
  **Tre andra tal i repot ser ut som versioner och är det inte**, och inget av
  dem kopplades till det här: en låtfils `version` (2/3) är *formatet* laddaren
  läser och går upp när en sparad låts form ändras; `sw.js`s `CACHE_NAME` är en
  cache-buster som måste ändras varje gång en precachad fil gör det, alltså
  långt oftare än en release; och manifestet bär ingen version alls, eftersom
  Web App Manifest-specen inte har någon sådan medlem och ett påhittat fält
  vore ett fält ingen läser. Att binda ihop dem hade knutit ett releasenummer
  till scheman som inte är releaseschemat.
  Verify-steget hämtar `APP_VERSION` ur källan i stället för att skriva av den
  (samma regel som `auditBundledSongs()`), öppnar Help via menyn — en version
  ingen kan nå är ingen version — och kräver dessutom att låtformatets version
  *inte* är samma tal, eftersom jämförelsen annars skulle passera om de två
  någon gång slogs ihop. Tre injektioner, en i taget: boot-passet borttaget
  (dashen står kvar), en literal inskriven i markupen (driver isär från
  konstanten), och ett värde som inte är tredelat. Alla tre fångade.

- [x] **Tre röda verify-steg, tre olika orsaker — och bara en av dem den
  uppenbara.** Alla tre uppstod när rytmspårets gutter-etiketter blev spelbara
  `.dkey`-knappar, men bara den första handlade om just det.
  1. *Keyboard gutter* letade efter `.glabel` i rytmspårets gutter. Rakt av en
     inaktuell selektor; namnen finns kvar, de sitter på knappen nu.
  2. *MIDI input* plockade rytmspåret med `.track:has(.glabel.rhy)` och fick
     `null`. Det är **andra gången** ett steg som gissar sig till spårets sort
     ur en kontroll som råkar sitta där går sönder av en orelaterad ändring —
     första gången var arton ställen som läste "har en vågformstrigger", vilket
     är hela skälet till att en `.track`-rad numera säger `data-kind` om sig
     själv. Nu läser steget den, och namnger dessutom vad den letade efter:
     felet var `null.click`, som inte säger vilket spår som saknades, och det
     var mest det som fick en trasig selektor att se ut som en appbugg.
  3. *Drum kits* var inte alls vad felmeddelandet sade ("auditioning a hit
     should build filters to record" — alltså: appen bygger inga filter). Två
     steg installerade var sin biquad-inspelare via
     `Page.addScriptToEvaluateOnNewDocument`, och båda gjorde
     `Object.defineProperty(f.frequency, 'value', …)` mot **prototypens**
     descriptor. Den som körs sist *ersätter* den andra i stället för att
     kedjas efter den, så den tidigare inspelaren tystnar utan ett ljud.
     Varför just den kombinationen: nya-dokument-skript gäller bara framtida
     laddningar, så velocity-steget (som registrerar först och kör före) hade
     sin inspelare i fred, medan *Drum kits* kör efter att gutter-steget
     registrerat sin och därför fick en död array. Två åtgärder: varje
     inspelare kedjar nu genom `Object.getOwnPropertyDescriptor(f.frequency,
     'value')` med prototypen som reserv, och *Drum kits* installerar sin egen
     i stället för att låna velocity-stegets — det senare gjorde dessutom att
     steget var meningslöst under `--only` (arrayen fylldes aldrig, så det föll
     mot fullt frisk kod), vilket är samma koppling mellan steg som `fresh()`
     tog bort överallt annars.
  **Om injektionerna:** fyra kördes, en i taget. Den första var riktad mot
  `getTrackKit()` och steget förblev grönt — inte ett svagt steg, utan en
  injektion mot kod steget aldrig når: schemaläggarna får sitt kit-id genom
  `getTrackKitId()`, och `getTrackKit()` används bara av UI:t. Omriktad dit
  fångades den, liksom en mot `scheduleDrum()`s `kitId` (som bara rör ljudet
  och lämnar etiketten rätt) — vilket är det som visar att den nya inspelaren
  mäter samma sak som den gamla.
  Kedjningen i sig fälls inte av något steg i dag: med tre inspelare igång är
  den nyaste ytterst och skulle fungera även utan den. Den är där för nästa
  inspelare, inte för den här.

- [x] **Fyra Web Audio-antaganden kontrollerade mot specen i stället för mot
  minnet.** Tre ställen i koden ser ut som godtyckliga fudge-faktorer och är
  det inte, och en fjärde egenskap är hela skälet till att en LFO får lämnas
  inkopplad. Alla fyra höll — ingen kodändring behövdes, bara citat på de
  ställen där en senare läsare annars rimligen "förenklar" sönder dem.
  (`www.w3.org` var blockerad av sessionens nätverkspolicy; specens
  Bikeshed-källa på `raw.githubusercontent.com/WebAudio/web-audio-api/main/
  index.bs` gick att hämta i sin helhet och är dessutom greppbar,
  `Level: 1.1`.)
  1. **`cancelScheduledValues` tar bort händelser `>=` cancelTime**, inte `>`.
     Release-rampens slutevent som ligger exakt på `startAt` raderas alltså —
     precis antagandet bakom `VOICE_RELEASE_PAD`. Specen går längre än jag
     skrev: den varnar uttryckligen att avbrutna automationer "may cause
     discontinuities because the original value … is restored immediately".
     Klicket var alltså en dokumenterad fallgrop, inte en härledning.
  2. **En exponentiell ramp kan varken nå eller lämna noll.** "If \(V_0\) and
     \(V_1\) have opposite signs or if \(V_0\) is zero, then \(v(t) = V_0\) …
     This also implies an exponential ramp to 0 is not possible." Det är
     därför `applyAdsrEnvelope()` använder `0.0001` i bägge ändar; med `0` i
     starten hade rampen varit en no-op och **varje not tyst**.
  3. **`AudioParam`-ingångar summeras** — "the sum of the
     `paramIntrinsicValue` value and the value of the input AudioParam
     buffer". Det är specificerat, inte tur, och är vad som gör att per-spårs-
     vibrato *adderas till* per-not-flaggan och att tremolo-LFO:n kan läggas
     ovanpå en gain-nods eget värde.
  4. **En stoppad källa tystnar, den försvinner inte** — "after a source has
     been stopped … the source MUST then output silence (0)". Tillsammans med
     punkt 3 är det skälet till att en förbrukad tremolo-LFO får sitta kvar
     inkopplad på en *poolad* gain-nod: den bidrar med 0 till nästa not.
- [x] **Vågformer och effekter är ritade i stället för enbart namngivna.**
  En tabell, `GLYPHS`, håller små inline-SVG:er i en 24×12-viewBox med y=6
  som nollinje, ritade med `currentColor` så samma glyf funkar på en tänd
  knapp, en dämpad panelrubrik och ett hover-läge utan omfärgade kopior.
  Tre användningar: (1) vågformsväljaren är nu sex ikonknappar
  (`role="radiogroup"` + `aria-checked`, samma mönster som
  Pen/Eraser/Grab) i stället för en `<select>` — valet *är* "vilken av de
  här formerna", och en rullgardin visade bara en form i taget, dessutom
  kan en `<option>` inte bära SVG över huvud taget; (2) per-not-växlarna
  har fått sin effekt ritad ovanför etiketten; (3) ✨ FX-panelens fem
  grupper har fått rubriker med glyf i stället för anonyma hårstreck —
  förkortningar som Thr/Rat/Atk/Rel läser sig som en kompressor först när
  man vet vilken grupp man tittar på.
  Där en per-not-flagga och en per-spårs-kontroll betyder *samma* effekt
  delar de medvetet glyf, för att de ska läsas som samma sak i två
  omfattningar; att den ena är fast och den andra reglerbar är vad
  `title`-texten är till för.
  Glyferna är `aria-hidden` — varje kontroll behåller sitt eget textnamn,
  och det valda vågformsnamnet skrivs dessutom ut under knappraden, så
  ingenting hänger på att känna igen en ikon. Två fällor upptäcktes när
  regressionstestet skrevs: en assertion som jämförde knappens
  `textContent` mot dess etikettelement passerade när *bägge* var tomma
  (den kollade konsekvens, inte att namnet fanns — nu jämförs de sju
  faktiska namnen), och avläsningar som inte var begränsade till ett spår
  läste ihop alla spårs väljare till en enda lista.
  EQ-glyfen ritades först som tre reglage men blev till daggar i 18px, och
  är nu en responskurva som håller sig läsbar i vilken storlek som helst.
- [x] **Hela gränssnittet ritas nu ur samma tabell.** Uppföljning på
  ovanstående: menyn, verktygsfältet, spårhuvudenas knappar och dialogernas
  rubriker körde fortfarande emoji, som renderas i systemets egen färg och
  stil — helfärgade bilder inklistrade i ett monokromt streckat gränssnitt.
  `GLYPHS` fick 22 nya ikoner i en **kvadratisk 24×24-ruta**; en post är
  antingen en naken lista med paths (den breda 24×12-rutan för vågformer och
  effekter) eller `{ box, paths }`, så vilken ruta en glyf använder är en
  egenskap hos glyfen och inte något varje anropspunkt måste veta. Statisk
  markup bär `data-glyph="namn"` och fylls i av ett enda pass vid uppstart;
  JS-byggda knappar använder `setGlyphLabel()`.
  **Behållet med flit:** transporten (`⏮ ■ ▶ ↺`), ångra/gör om, `▾`/`▸`,
  `✕`-stängningarna och `+`/`−`-stegarna. De läser som typografi, inte som
  inklistrade bilder, och en streckad play-triangel ser sämre ut än den
  fyllda alla förväntar sig. `verify.js` granskar varje knapp i verktygsfält,
  meny och spårhuvuden mot en explicit undantagslista, så uppdelningen är ett
  nedskrivet beslut och inte en glömska — och kollar i samma svep att ingen
  knapp tappat sitt tillgängliga namn, eftersom en glyf är `aria-hidden` och
  en ikonknapp utan text eller `aria-label` vore namnlös. Bägge felfallen
  provades genom att införa dem.
  Två ikoner ritades om efter att ha setts i rätt storlek: suddgummit blev en
  klump och repeat korsade sina pilspetsar. Hjälptexten pekade ut knappar med
  deras emoji ("🎵 Songs…"), vilket blev inaktuellt — den namnger dem nu med
  sina etiketter i stället. Markörflaggan är ett CSS-pseudoelement och kan
  inte anropa `glyph()`, så den fick samma form som en inbäddad data-URI.
  **Efterföljare:** rename-pennan efter låtnamnet (`✎` i ett `::after`) blev
  kvar första omgången — knappen är ett riktigt element, så den bär nu en äkta
  `glyph('pen')`, vilket också gör att den ärver `currentColor` och tänds med
  etiketten vid hover (det gjorde det fasta dämpade pseudoelementet aldrig).
  `updateSongNameUI()` skrev tidigare `textContent`, vilket hade raderat ett
  tillagt barn vid varje namnbyte, så namnet ligger i ett eget `<span>` med
  ellipsen på sig — pennan krymper inte hur långt namnet än är.
  Att den överlevde första omgången berodde på två luckor i granskningen, bägge
  nu täppta: den läste bara verktygsfält, meny och spårhuvuden (masterremsan
  och dialogerna låg utanför), och den läste bara `textContent`, som aldrig ser
  ett `::before`/`::after`. Dessutom stod `✎` i undantagslistan från när den
  var avsiktlig — negativtestet passerade tyst tills den togs bort därifrån.

- [x] **Ljudgrafens uppbyggnad var duplicerad på tre ställen** —
  `ensureCtx()` (live-uppspelning), `renderSongToWav()` (WAV-export) och
  `ensureChannelNodes()` (nytt spår mitt i sessionen) byggde var sin
  nästan identiska kopia av både master-bussen (gain/ducking/EQ+komp/
  bitcrush/de tre send-bussarna) och varje spårs kanalkedja (gain →
  komp → bitcrush? → tremolo → panner/mätare/sänder). Efter en fråga om
  vad som skulle designats annorlunda om appen byggdes om från grunden
  pekade vi ut just detta som den konkreta punkten — det är exakt den
  dupliceringen som gjort varje ny per-spårs-effekt (Crush, Tremolo)
  riskabel att lägga till, eftersom man var tvungen att komma ihåg att
  uppdatera kopplingen på alla tre ställen för hand. Bröts ut till två
  delade funktioner, `buildMasterBus(ctx)` och
  `buildChannelChain(ctx, id, withAnalyser)`, som nu anropas från alla
  tre ställena istället. Enda skillnaden mellan live och offline är att
  `ensureCrusher()`/`ensureTrackCrusher()` nu returnerar sitt
  worklet-uppgraderings-`Promise` — `renderSongToWav()` väntar in det
  innan `startRendering()` (en offline-rendering körs en gång,
  deterministiskt, och behöver vara fullt kopplad från start), medan
  live-uppspelning fortfarande struntar i det och låter bypass-kopplingen
  uppgraderas i bakgrunden som förut. Nettoresultat: ~90 rader mindre
  duplicerad kod, verifierat i webbläsaren (live-uppspelning, nytt spår
  mitt i sessionen, WAV-export) utan nya konsol-fel.
- [x] **Varje ny per-spårs-effekt krävde ~8 handpåförda ändringar** — punkt
  #2 från samma retrospektiv-fråga som ovan. Delay/Chorus/Reverb-send,
  Compressor, Bitcrush och Tremolo hade var sin nästan identisk
  inläsnings-/valideringsblock i `applySavedMix()` (~45 rader) och var
  sin nästan identisk fält-renderingskod i `buildFxPanel()` (~60 rader)
  — fyra ställen som båda måste hållas synkade för hand vid varje ny
  effekt eller parameter. Bröts ut till en enda tabell,
  `TRACK_FX_REGISTRY` (en post per `state.*`-slice med `get`/`set`/
  `apply`-funktioner plus varje fälts min/max/steg/format/
  klipp-vid-inläsning-regler), som båda `applySavedMix()` och
  `buildFxPanel()` nu itererar generiskt istället för att var och en
  hårdkoda logiken. Bevarar alla befintliga särdrag exakt (Compressorns
  fyra fält klipps INTE vid inläsning, till skillnad från de
  procent-liknande fälten som klipps till [0,1]; `fxSend.reverb` är
  fortfarande det enda valfria fältet med ett default-värde, för
  bakåtkompatibilitet med låtar sparade innan Reverb-sändningen fanns).
  Medvetet INTE utökat till att även driva ljudgraf-uppkopplingen
  (`createChanComp()`/`createChanTremolo()`/`ensureTrackCrusher()`/
  `createTrackFxSends()` är för olika i form — en vanlig nod jämfört
  med en asynkron worklet-insert jämfört med tre send-tappar — för att
  en delad abstraktion där ska löna sig) eller Song I/O:s andra
  ställen (`currentSongData()`/`autosave()`/`snapshotSong()`/
  `restoreSnapshot()` refererar redan bara `state.fxSend` osv. som
  vanliga objekt-literal-nycklar, redan så enkelt det kan bli).
  Verifierat i webbläsaren: alla fält i alla fyra grupper på både
  tonalt och rytm-spår, spara/ladda-rundtur (inklusive
  reverb-default-fallet), och Reset-knappen, allt utan nya konsol-fel.
- [x] **Ingen återanvändbar regressionskoll fanns kvar i repot** — punkt #3
  från samma retrospektiv-fråga som de två föregående punkterna. Varje
  funktion i den här sessionen krävde att ett engångs-Playwright-skript
  skrevs i en scratchpad för att verifiera att inget gått sönder, och
  kastades sen — samma sak fick uppfinnas om och om igen. Lade till
  `verify.js`, incheckad i repot: startar sin egen `dev-server.js` på
  en engångsport, kör igenom en handfull kärninteraktioner (tomt
  projekt vid start, ladda ett exempel via Songs-menyn,
  Automation-/FX-panelerna, uppspelning, lägg till/ångra ett spår), och
  faller om någon förväntan är fel ELLER om sidan loggar ett
  konsol-fel/en ohanterad exception när som helst under körningen —
  verifierat att den passiva fel-uppsamlingen faktiskt fångar sådant
  (testat med ett medvetet `console.error`/en medveten ohanterad
  exception, båda fångades och fällde körningen korrekt).
  Pratar med webbläsaren direkt via Chrome DevTools Protocol
  (`WebSocket` + JSON-RPC, bara Node:s egna inbyggda moduler) istället
  för ett automationsbibliotek som Playwright — matchar projektets
  "inga beroenden att installera"-regel istället för att introducera
  repots första npm-beroende (och därmed `package.json`/
  `node_modules`); `element.click()`/`dispatchEvent()` via
  `Runtime.evaluate()` ersätter det ett bibliotek annars hade gett,
  och slipper dessutom helt den tidigare i sessionen upptäckta
  klick-missar-p.g.a.-scroll-clipping-buggen eftersom det inte är
  riktiga koordinatbaserade klick genom renderingspipelinen. Hittar en
  lokal Chromium-baserad webbläsare automatiskt (`CHROME_PATH` för att
  override:a). Inte en fullständig testsvit — bara CLAUDE.md:s
  beskrivning av "inget testkommando" uppdaterad till att nämna
  `verify.js` som det närmaste som finns, fortfarande inget
  build/lint-kommando.
- [x] **Tre buggar hittade vid en genomgång av hela koden** (efterfrågad inför
  en merge). Alla tre var äldre än ackord-arbetet, men de två första blev
  åtkomliga/synliga först i och med det:
  1. **Rytmspår raderade hela kolumnen vid placering** —
     `onRhythmCellClick()` filtrerade på `h.start !== col` utan att titta på
     `h.type`, så ett nytt slag tog bort alla andra slag i samma kolumn. Det
     gjorde det omöjligt att för hand lägga kick och hihat på samma slag.
     Syntes inte tidigare eftersom inbyggda 🥁-mallar
     (`insertPatternIntoRhythm()`) skriver arrayen direkt och inlästa låtar
     aldrig går via klick-vägen. Notera att både `DESIGN.md` och ackord-specen
     *påstod* att slag redan samexisterade över rader — det stämde alltså inte
     för klick-vägen. Nu filtreras på `start` **och** `type`, rytm-motsvarigheten
     till samma-tonhöjd-regeln för noter.
  2. **Portamento gick sönder runt ackord** — `scheduleTrackNotes()` letade
     mål som `sorted[i + 1]` i en array sorterad på `start`. Med ackord är
     nästa element oftast ett syskon med samma `start`, vilket gav två fel:
     porta på en ackordton ignorerades helt (spelades som vanlig not), och en
     porta-not som gled in i ett ackord "åt upp" en godtycklig ackordton via
     `i++` så att den bara ljöd som glidningens svans i stället för som egen
     stämma. Nu söks målet på *tid* i stället, tonen närmast i tonhöjd väljs
     (kortaste glidningen, och deterministiskt där array-ordningen inte var),
     och konsumerade mål spåras i ett `Set` i stället för med `i++`.
  3. **Radering kunde flytta markeringen till fel not** — `deleteNote()`
     nollställde `state.selected` bara vid exakt index-träff, men `selected`
     är ett *index* och radering skiftar alla efterföljande ett steg ner.
     Markera not 3, sudda not 1 → inspektorn och `.selected` hoppade till
     not 4, och nästa redigering (velocity, effekter, Delete) träffade fel
     not. Nu återankras markeringen på identitet i stället för index.
  Två regressionstester tillagda i `verify.js` (rytm-kolumnen och
  markeringen), båda verifierade att de faktiskt fäller den ostädade koden.
  Portamento-fixen har ingen DOM-observerbar effekt och testas inte
  automatiskt — den verifierades mot sex scenarier med en fristående
  simulering av schemaläggningsloopen (inte incheckad, eftersom en kopia av
  algoritmen skulle glida isär från `index.html` och ge falsk trygghet).
- [x] **`dev-server.js` sökvägskontroll var för slapp** — `file.startsWith(ROOT)`
  släppte igenom en systermapp med samma prefix via `..`: en förfrågan om
  `/../music-studio-anteckningar/secret.txt` normaliserades till
  `/home/user/music-studio-anteckningar/secret.txt`, som mycket riktigt
  börjar med `/home/user/music-studio` och alltså serverades. Bara
  utvecklingsservern, men den lyssnar på alla gränssnitt. Jämför nu mot
  `ROOT + path.sep`. Verifierat båda hållen mot en riktig systermapp
  (403 efter, 200 före).
- [x] **`startMoveHit()` raderade hela landningskolumnen** — samma buggfamilj
  som `onRhythmCellClick()` ovan, fast vid släpp i stället för vid klick:
  `filter(h => groupSet.has(h) || !group.some(g => g.start === h.start))`
  jämförde bara `start`, inte `type`. Drog man snaren till kickens kolumn
  försvann kicken, trots att de ligger på olika rader. Verifierat i
  webbläsaren: två slag → drag → ett slag kvar. Notera att jag först
  beskrev det här som motsatsen ("deduplicerar inte, staplar dubbletter")
  efter en för snabb läsning — filtret fanns, det var bara för brett.
  Jämför nu på `start` **och** `type`, och `verify.js`-steget för rytm
  täcker även drag-fallet.
- [x] **Kollisionsregeln och markeringen centraliserade** — uppföljning på
  frågan om GUI:t borde skrivas om i React. Slutsatsen blev nej: ingen av de
  buggar vi hittat låg i renderingen, utan i domänlogiken. Två mönster gick
  igen, och båda är nu åtgärdade i stället.
  1. **Kollisionsregeln var handkopierad på sju ställen.** Samma-tonhöjd-
     villkoret fanns i fyra varianter, samma-typ-villkoret i två, och varje
     gång någon skrev om det för hand drev det isär — fem av de buggar vi
     rättat i den här omgången var exakt det. Nu finns `notesConflict(a, b)`
     och `hitsConflict(a, b)` som enda sanning, med `clearOverlaps(notes,
     probe, keep)` som omslag för det vanliga fallet. Alla vägar som placerar,
     drar, knuffar, klistrar in eller släpper går genom dem.
     Refaktoreringen avslöjade en sjätte instans direkt: `pasteClipboard()`s
     rytmgren nycklade på kolumn i stället för kolumn+typ, så en kopierad
     kick+snare-stapel tappade ena raden vid inklistring *och* rensade
     landningskolumnens övriga rader.
  2. **`state.selected` var ett index.** Nu `{ track, note }` med
     notobjektet självt. `renderInspector()` kontrollerar fortfarande att
     noten faktiskt finns kvar i spåret innan den visar reglage, eftersom
     ångra/inklistring/drag kan ha tagit bort den.
  Under verifieringen föll ytterligare en bugg ut, av samma familj:
  `state.multiSelected` är underförstått knuten till `state.activeTrack`, men
  `addTrack()`/`addRhythmTrack()`/MIDI-importen satte `state.activeTrack`
  direkt förbi `setActive()` — som sedan tidig-returnerade eftersom id:t redan
  stämde. Markeringen från det gamla spåret låg alltså kvar, och nästa
  piltangent-knuff **kopierade in rytmspårets slag i det nya tonspåret** som
  trasiga noter (`freq` undefined). Alla tre går nu via `activateTrack()`.
  Fyra nya steg i `verify.js` (12 → 14 totalt), alla verifierade att de
  fäller den ostädade koden.
- [x] **Fler ackordvarianter i notinspektorn** — den ursprungliga specen lämnade
  uttryckligen dörren öppen ("7ths, sus, dim, aug … can be added later as more
  buttons in the same panel"). Nu tio: `5` (kvintackord), `maj`, `min`, `dim`,
  `aug`, `sus2`, `sus4`, `7`, `maj7`, `m7`. Eftersom `addChordAbove()` redan
  var generisk över intervall-listan blev det en datatabell (`CHORD_PRESETS`)
  plus layout — ingen ny logik, och nästa ackord är en rad i tabellen.
  De två breda knapparna ("Add Major Chord") ersattes av ett kompakt rutnät
  med korta etiketter och `title`-tooltips för de fullständiga namnen, samma
  grepp som ✨ FX-panelen redan använder för Thr/Rat/Atk/Rel. `auto-fill` i
  grid:en gör att knapparna flödar om i stället för att spilla över, vilket
  behövs eftersom inspektorn blir en bredare bottenplatta på mobil.
  Verifierat i webbläsaren att alla tio ger rätt intervall (mätt som radavstånd
  i pianorullen, 11px per halvton): `5`→[0,7], `maj`→[0,4,7], `min`→[0,3,7],
  `dim`→[0,3,6], `aug`→[0,4,8], `sus2`→[0,2,7], `sus4`→[0,5,7], `7`→[0,4,7,10],
  `maj7`→[0,4,7,11], `m7`→[0,3,7,10]. Ett nytt `verify.js`-steg täcker att hela
  tabellen renderas, att varje knapp har tooltip, och att `maj7` (den nya
  tre-tons-formen) röstas rätt — de äldre stegen provade bara `maj`.
- [x] **Arpeggio-knapparna använder samma palett** — uppföljning på punkten
  ovan. `note.arp` och `CHORD_PRESETS.intervals` råkade redan använda exakt
  samma konvention (halvtonsavstånd *över* grundtonen — `scheduleTone()`
  lägger själv till `note.freq` först när den cyklar arpeggiot), så det blev
  en direkt mappning utan omräkning. Arpeggio-raden går från två trioler till
  samma tio voicings som Chord-raden, och de delar nu CSS-klass
  (`.arp-presets`/`.chord-presets` → en gemensam `.preset-grid`). Knapparna
  taggas `data-arp` respektive `data-chord` så att både testerna och
  CSS-selektorer kan skilja raderna åt trots delad klass. Skillnaden mellan
  raderna är oförändrad och nu tydligare beskriven i hjälpen: arpeggiot
  behåller *en* not som sveper genom ackordet, Chord lägger till riktiga
  noter. Nytt `verify.js`-steg kollar att båda raderna erbjuder samma
  voicings, att `m7` skriver `3,7,10` i Arpeggio-fältet, att inga noter
  läggs till (det är skillnaden mot Chord) och att ♪-märket dyker upp.
- [x] **Hopfällbara palettnät i notinspektorn** — efter frågan om högerpanelen
  borde få ett fliksystem. Jag mätte panelen först i riktiga fönsterstorlekar:
  745px innehåll, och sektionerna fördelade sig `Selected note` 91px,
  `Modulation` 93px, `Pitch` 235px, `Chord` 149px, `Texture/FX` 93px. Alltså
  var **Pitch + Chord 52% av panelen**, och det var de två tio-knappars-näten
  som just tillkommit. På 1920×1080 och 1440×900 fick den plats med 2px till
  godo; på 1366×768 scrollade den 106px och på 1280×720 154px.
  Slutsatsen blev att problemet inte var "fem sektioner är för många" utan två
  nät, så flikar vore fel verktyg: panelens viktigaste egenskap är att man ser
  på en blick vad som är påslaget (knapparna lyser), och en flik hade gömt ett
  aktivt Vibrato bakom en annan flik. Näten ligger nu bakom en
  `▸ presets`-fällning, förvalt stängd och ihågkommen per webbläsare
  (`openPalettes`/`localStorage`, samma mönster som `collapsedTracks`).
  Resultat: 745px → **548px**, får plats utan scroll på alla testade
  storlekar, och varje tillståndsbärande knapp förblir synlig.
  `togglePalette()` anropar bara `renderInspector()` och inte `render()` —
  inget utanför inspektorn ändras, och en ren UI-växling ska inte bygga om
  griden (5760 celler per rytmspår).
  Två testsaker föll ut: ett kollapsat nät renderar **inga** knappar alls, så
  `verify.js` måste fälla ut paletten först (`openPalette()`) — annars hade
  stegen klickat på element användaren inte kan nå, och `element.click()`
  fungerar även på dolda noder. Och när jag lade till det avslöjades att
  arpeggio-stegets etikettjämförelse passerade **tomt mot tomt**: föregående
  steg stänger inspektorn (ackordknappen nollar `state.selected`), så båda
  listorna var tomma och likhetstestet höll av fel anledning. Steget markerar
  nu en not först och kräver att listan inte är tom.
- [x] **Notinspektorn omgrupperad: Pitch, Sound och Add chord.** En
  designgranskning av panelen hittade att grupperingen, inte utseendet, var
  problemet. **Bend, Arpeggio och Portamento har alltid uteslutit varandra** —
  att slå på en nollade de andra — men Portamento låg under *Modulation* och
  de två andra under *Pitch*, så ett val raderade tyst ett annat man inte såg.
  Duty cycle låg under Pitch fast pulsbredd är klang, och *Chord* var en panel
  som bara innehöll en hopfälld länk, trots att det är den enda kontrollen som
  *skapar* noter.
  Nu tre grupper: **Pitch** är ett `role="radiogroup"`-val av hur tonhöjden
  rör sig — None / Bend / Arpeggio / Glide — där bara det valdas eget reglage
  syns. Valet läses ur noten i uppspelningens ordning (glide, arpeggio, bend)
  och lagras inte separat, så val och not kan inte gå isär; varje val startar
  från något hörbart (Bend +2, Arpeggio 4,7), och att tömma värdet är att
  välja None. Arpeggio-förvalen visas direkt när Arpeggio är valt, utan
  fällning. **Sound** är de sex på/av-knapparna (två rader om tre, så Reverb
  inte längre står ensam) plus Duty på square-spår. **Add chord** är en knapp
  vid Delete, med samma ihågkomna fällning som förut. Arpeggio-fältet fick
  samma stil som Bend-fältet (ett nakent textfält behöll webbläsarens ljusare
  ruta). Datamodellen och sparformatet är orörda.
  Skissen i TODO.md:s avfärdade fliksystem hade samma gruppindelning; den är
  gjord utan flikar, eftersom flikar hade gömt ett påslaget Vibrato — samma
  skäl som när fliksystemet avfärdades. Två avvikelser från skissen:
  portamento hör till Pitch (det utesluter bend och arpeggio) och duty till
  Sound.
  Verify: ett nytt steg går igenom alla fyra val mot den sparade noten, att
  de andra två nollas, att Bend 0 är None, att en handskriven not med både
  arpeggio och glide visar Glide, och att Sound håller rätt knappar och Duty.
  Fällningssteget kräver nu en enda fällning och mäter 1366×768-passningen
  både på en vanlig not och med arpeggio-förvalen synliga. Sex
  felinjiceringar (fel läsordning, val som inte nollar, Duty kvar i Pitch,
  förval bakom fällning, inget startvärde, Add chord öppen från början) — alla
  röda.
- [x] **Tillgänglighetsgenomgång** — mätte först i webbläsaren i stället för att
  gissa. Utfallet var blandat: alla 14 reglage, 7 selects och alla knappar
  hade redan tillgängliga namn (via `title`), alla fyra dialoger hade
  rubriker, och `lang="en"` fanns. Fyra verkliga luckor:
  1. **Ingen synlig fokusmarkering.** Ingen `:focus`-regel alls i CSS:en, och
     `outline: none` på det aktiva verktyget tog bort webbläsarens egen. På
     den här paletten försvinner default-ringen ändå. Nu en
     `:focus-visible`-ring i `#7fd4ff` (11.3:1 mot bakgrunden).
  2. **Inga landmärken.** `main:0 nav:0 header:0 aside:0`, ingen `h1`. Nu
     `<main>`/`<aside>`/`role="toolbar"`, en dold `h1` och en skip-länk.
  3. **Griden var osynlig för hjälpmedel** — 1025 noter och 349 slag, noll med
     roll, namn eller fokuserbarhet. Nu har varje lane, not och slag ett
     `aria-label` (tonhöjd/trumma + takt och slag), och **Shift+←/→** stegar
     markeringen genom aktivt spår medan **Home**/**End** hoppar till
     ändarna, annonserat via en `aria-live`-region. Vanliga piltangenter
     knuffar fortfarande, så inget inarbetat ändrades — Shift+piltangenter
     var lediga. Noter använder *roving tabindex* så Tab inte vandrar genom
     hundratals block.
  4. **Tillstånd låg bara i CSS-klasser.** Mute/Solo och per-not-växlarna har
     nu `aria-pressed`; Pen/Eraser/Grab blev en `role="radiogroup"` med
     `aria-checked` eftersom det är ett val och inte tre oberoende växlar.
     Ikonknappar som bara gick att tolka positionellt (M/S/R/✕ per spår)
     namnger nu sitt spår.
  Dessutom: panelrubrikerna låg på 3.23:1 kontrast (under AA) och är nu
  5.32:1. Brödtext och dämpad text klarade redan AA.
- [x] **Skapa noter från tangentbordet** — löst: armera ett spår med **R** och
  skriv in noter med steginmatning (se "Interaktion / touch"), allt uppläst.
- [x] **Rumslig modell av griden** — markören rör sig nu i bägge riktningar:
  `←`/`→` genom tiden, `↑`/`↓` mellan spåren (armeringen följer med, det
  finns bara en), `Home`/`End` till låtens början respektive *ett steg efter
  spårets sista objekt* — dit man skulle skriva vidare, inte till låtens
  slut. Och det som faktiskt saknades: **varje förflyttning läser upp vad
  markören landar på**, inte bara var den är (`stepContentsLabel()`/
  `announceStep()` — "bar 2 beat 3, C4, E4" eller "empty", ackord låga till
  höga). En markör som bara säger var den är berättar hur långt man gått men
  ingenting om vad man gått förbi; det är skillnaden mellan att navigera en
  stämma och att räkna takter i mörker. Därmed går griden att *läsa* utan
  pekdon, inte bara skriva till.

- [x] **`cdp.send()` har fått en deadline.** Sviten kunde hänga för evigt:
  `send()` la sitt löfte i `pending` och ingenting avvisade det någonsin, så
  ett uteblivet CDP-svar blev tystnad i 25 minuter i stället för ett fel.
  `waitFor()` *har* en timeout (5 s) men den hjälpte inte — `waitFor` blockeras
  inuti sitt allra första `cdp.evaluate`, så dess klocka hinner aldrig räkna
  ned. Åtgärden hörde alltså hemma på `send()`, inte på `waitFor()`. Två
  minuter per begäran: långt bortom varje legitimt anrop (det trögaste är en
  offline-WAV-rendering inne i `Runtime.evaluate`) och långt innanför vad man
  hinner upptäcka för hand. Nästa hängning blir ett namngivet fel med
  metodnamnet i. 50/50 gröna steg med deadlinen på plats, så inget legitimt
  anrop ligger i närheten av taket. **Vad som utlöser hängningen är
  fortfarande okänt** — misstanken är att
  `Page.addScriptToEvaluateOnNewDocument` staplar på sig så att varje ny sida
  vid steg 37 bär ett tiotal prototyp-patchar, men det är en gissning, inte
  en mätning, och den här posten fixar symptomet med flit: en tyst hängning
  går inte att felsöka, ett namngivet fel gör det.

- [x] **Tre efterspel till masterstrippen — och ett test som passerade trots
  buggen.** Kodgranskningen av #116 hittade tre saker, alla riktiga:
  1. **Mastervolymen stal markeringen.** Klick-lyssnaren låg på hela cellen,
     och reglaget ligger inuti den, så ett drag i masterfadern körde
     `selectMaster()` och kastade bort notmarkeringen. Kommentaren jag skrev
     påstod att det var vad ett spårs volymreglage redan gjorde — fel:
     `buildHeader()` stoppar uttryckligen `mousedown` på sitt reglage, så
     ett spår aktiveras *inte* av att man drar i dess fader. Nu matchas
     vilken nästlad `input`/`button`/`select` som helst, så en kontroll som
     läggs till i cellerna senare ärver regeln.
  2. **`stripFocus` överlevde ägarbytet.** På ≤760px öppnas strippen bara
     för den `stripFocus` pekar ut, så ett kvarglömt `lead::eq` gjorde att
     mastercellerna ritades som markerade medan inspektorn fortsatte visa
     Leads kedja. `dropStripFocusUnless()` städar nu i bägge riktningarna.
  3. **Cellerna gick inte att nå från tangentbordet.** De är `<div>`:ar runt
     ett reglage och en mätare; att göra dem `role="button"` hade nästlat en
     fokuserbar kontroll inuti en knapp, vilket är ogiltigt. I stället är de
     en pekdonsgenväg, och Master FX-knappen — en riktig `<button>` i
     tab-ordningen — markerar bussen i bägge riktningar av sin växling.
     `selectMaster()` annonserar dessutom i `#a11y-status`, eftersom
     kolumnen som byter ägare ligger långt från kontrollen man använde och
     fokus inte flyttar sig alls på tangentbordsvägen.

  **Det dyra i den här omgången var testet, inte fixen.** Regressionssteget
  för (2) skrevs om tre gånger:
  - Första versionen dog på `null` (inget spår hade något chip att klicka
    på) — den "föll" mot trasig kod, men av fel skäl.
  - Andra versionen nådde sin assertion men **passerade mot den obuggade
    koden**: på bred vy renderas bägge ägarna oavsett, så buggen lämnar inga
    spår i DOM:en. Ett test som inte kan misslyckas är inte ett test.
  - Tredje versionen sätter fokus på bred vy (det är enda sättet — på smal
    finns strippen inte förrän ett chip finns, och chip finns bara när en
    effekt är i bruk), emulerar sedan 700px via
    `Emulation.setDeviceMetricsOverride` och gör sin assertion där. Först då
    föll den på sin egen felutskrift.
  Lärdomen är den vanliga, men den kostade tre körningar den här gången:
  **injicera buggen och kontrollera att testet faller på rätt rad** — inte
  bara att sviten blir röd.

- [x] **De två uppskjutna punkterna från städningen, gjorda.** Bägge stod
  beskrivna i #118 som "rätt på sikt, fel tillfälle". Tillfället kom.
  1. **En ägare av inspektorkolumnen, i ett värde.** `masterStripOpen` plus
     ett `owner::effectKey`-prefix stavade samma faktum två gånger, hölls i
     takt av speglade anrop i bägge ändar, och behövde ett eget
     regressionstest för att bevisa att de faktiskt gjorde det. Nu är det
     `inspectorOwner` (ett spår-id eller `'master'`) och `stripFocusKey` (en
     naken nyckel som hör till den). `setInspectorOwner()` nollar fokus vid
     varje ägarbyte, så tillståndet där mastercellerna ser markerade ut medan
     inspektorn visar Leads kedja är inte längre möjligt att nå — det är
     borttaget ur representationen, inte bevakat.
     Det som gjorde ändringen värd risken var att `state.activeTrack` sattes
     direkt förbi `activateTrack()` på tre ställen (`restoreSnapshot`,
     `createNewSong`, låtinläsningen). De går nu genom `activateTrack()`;
     `toggleMultiSelect()` behåller sin egen hantering av `multiSelected` men
     flyttar kolumnen via `setInspectorOwner()`. Kvar är exakt två direkta
     tilldelningar, bägge inne i de funktioner som äger dem.
  2. **Spårhuvudets sexton `stopPropagation`-rader ner till en vakt.** Varje
     kontroll i huvudet stoppade `mousedown` för sig, så att huvudets eget
     `setActive` → `render()` inte skulle bygga om kontrollen mitt i ett
     klick. Det var sexton rader som ingenting kunde påminna en om att lägga
     till. Nu är det `e.target.closest('input, button, select, .th-name')` på
     containern.
  **Och den intressanta delen: sviten kunde inte se någon av dem.**
  `element.click()` skickar aldrig `mousedown`, så varenda befintligt steg
  hade passerat med vakten helt borttagen. Det nya steget använder därför
  `Input.dispatchMouseEvent` — ett riktigt klick genom Chromiums
  inmatningspipeline. Två injektioner, två utfall:
  - vakten helt borttagen → *"a real click on Mute was swallowed"*;
  - `.th-name` struket ur listan → *"double-clicking the track name should
    rename it"*.
  Den andra är poängen: att namn-spannet behövde stå med i listan var något
  jag hade resonerat mig fram till, inte mätt. Nu är det mätt.

- [x] **MIDI-klaviatur in, med anslagsstyrka.** `navigator.requestMIDIAccess()`
  bakom en menypost — uttryckligt, för webbläsaren frågar om lov och en fråga
  ingen bett om är brus. Omni över alla ingångar och kanaler: en enhetsväljare
  vore ett val till att göra, och att göra om varje gång något kopplas ur, för
  det vanliga fallet med precis en klaviatur på bordet. `onstatechange` fångar
  upp enheter som kopplas in senare och släpper hållna toner när en dras ur.
  **Allt nedströms är datortangentbordets egen väg**
  (`recNoteDown`/`recDrumDown`/`recKeyUp`), så monitorering, inspelning mot
  rutnätet och steginmatning inte kan gå isär mellan de två. Två saker skiljer:
  anslagsstyrkan är verklig, och trummor går via General MIDI.
  **Två mappningar delas med MIDI-filimporten i stället för att skrivas en
  gång till:** `midiVelToVel()` (1–127 → 0.1–1, avrundat till samma 0.05-steg
  som Velocity-reglagen erbjuder) och `GM_DRUM_REVERSE`. En fil och ett live-tagning
  har ingen anledning att vara oense om hur hårt samma 96 är. Anslagsstyrkan
  når **också monitorrösten**, inte bara den lagrade noten: spelar man svagt
  måste det *låta* svagt, annars är anslaget osynligt tills tagningen är klar.
  En not-on med velocity 0 är en not-*off* — en verklig och vanlig kodning,
  inte ett kantfall, eftersom många klaviaturer aldrig skickar `0x80`;
  behandlar man den som ett anslag fastnar varenda ton.
  **Vad som kostade tid:** `syncMidiUI()` anropades från en rad som låg
  *före* `let midiAccess`, alltså i dess temporala dödzon. Det är ett
  ReferenceError som tar hela modulen med sig — sviten svarade med 81 fel och
  en tom spårlista, inte med något som pekade mot MIDI. Lärdomen är att ett
  startanrop hör hemma under sina egna deklarationer, inte intill den knapp
  det målar.
  Verifierat utan hårdvara: `verify.js` stubbar `requestMIDIAccess` med en
  påhittad ingång och spelar riktiga meddelanden genom den. Injektionsprov
  (anslagsstyrkan ignorerad) gav *"velocity 51 should map to 0.40"*, så steget
  fångar sin egen regression. Pitch bend, modulationshjul och sustainpedal är
  medvetet utelämnade: appens `bend` är en per-not-flagga med fast form, inte
  en kontinuerlig kurva, så de kräver en ny modell för hur en böjning lagras —
  inte bara ny inläsning.

- [x] **Mobilen är en spelare, inte en hopkrympt editor.** Ingen komponerar på
  telefon med den här appen; att lyssna är däremot rimligt, och PWA:n går att
  installera på Android — så det är den skärmen en spelare hör hemma på.
  Under samma 760px-brytpunkt editorn redan använde döljer `body.player-mode`
  verktygsraden, hela editorlayouten och scrollisten **som grupp**, så en
  kontroll som läggs till i verktygsraden senare inte kan läcka in i spelaren
  genom att glömmas bort.
  **Editorn är dold, inte obyggd.** `render()` körs fortfarande och spelaren
  läser `visualPlayhead`, `COLS` och mastermätaren i stället för att hålla en
  andra kopia av transportens tillstånd; dess knappar *klickar editorns egna*.
  Att dölja kostar en klass, en andra uppspelningsväg hade kostat korrekthet.
  **Uppdateringen per bildruta hänger på `onPlayheadMove`** — en hook i
  `updatePlayheadPositions()` i stället för ett namngivet anrop. Spelarens
  bindningar ligger sist i modulen och den funktionen körs under boot-renderingen,
  så ett direktanrop hade läst dem i deras temporala dödzon. Det är exakt samma
  fälla som MIDI-omgången gick i dagen innan; den här gången undveks den i
  förväg i stället för att felsökas efteråt.
  **Vad skärmbilden visade som koden inte gjorde:** VU-mätaren ärvde
  masterlistens mått och blev en stump i fel bredd, och låtbeskrivningarna
  gjorde varje kort tre gånger för högt. Bägge syntes först när sidan
  renderades på 420px — inget i koden såg fel ut. Rendera och titta, läs inte
  bara.
  Verkat: `state.timeSig` är `{num, den}`, inte en array — mitt `.join('/')`
  kastade och tog med sig hela `renderPlayerHead()`, vilket i sin tur gjorde
  att låtlistan aldrig byggdes. Använder nu `tsId()` som redan fanns.
  Vägen tillbaka ("Open the editor anyway", en `localStorage`-flagga) finns
  för att en telefon i liggande läge och en mindre surfplatta hamnar under
  samma brytpunkt — en hård spärr hade strandsatt den som verkligen ville
  rätta en not.

- [x] **Spelaren är ett app-skal, inte en lång sida.** På telefon låg
  kontrollerna och låtlistan i samma flöde, så att tumma sig ner genom listan
  bar med sig Play och positionsraden ut ur bild — de två kontrollerna man
  sträcker sig efter *medan* något spelar och man letar efter nästa. Nu är
  `#player` en skärmhöjd med `overflow: hidden`, kortet/rubriken/redigerar-
  länken är fasta flexobjekt, och `#player-list` är det enda som rullar.
  Två detaljer är bärande, inte kosmetiska:
  - **`min-height: 0`** på listan. Ett flexobjekts `min-height` är `auto` som
    default, vilket låter listan växa till att rymma varje låt och trycka
    undan kortet i stället för att rulla inuti sin egen box. Utan den raden
    ser CSS:en rätt ut och gör ingenting.
  - **`100dvh` framför `100vh`.** `vh` räknas mot den *största* vyporten, så
    en telefons hopfällbara adressfält hade kapat botten precis när det är
    utfällt. `vh`-raden står kvar först som fallback.
  `overscroll-behavior: contain` hindrar en sving som når listans slut från
  att fortsätta ner i sidan bakom.
  **Testet mäter det i stället för att beskriva det:** det rullar listan på
  riktigt och kontrollerar att kortets `getBoundingClientRect().top` inte
  rör sig, att listan verkligen är sin egen rullbox (`scrollHeight >
  clientHeight`) och att sidan bakom inte också rullar. Vyporten tvingas till
  420x520 för just den mätningen — annars hade utfallet hängt på hur många
  `.json`-filer som råkar ligga i `songs/`, vilket inte är det som prövas.
  Injektion: med `flex`/`min-height`/`overflow-y` borttaget faller steget på
  *"the song list should be its own scrolling box"*.

- [x] **Var börjar det hacka? Mätt, och svaret låg inte där frågan pekade.**
  Frågan var hur många spår och samtidiga effekter appen tål. Det finns inget
  tak i koden — `addTrack()` lägger bara till, och `MAX_COLS` (576 åttondelar,
  72 takter i 4/4) begränsar bara längd — så gränsen är rendertid. En
  `render()` är vad en dragning väntar på.
  Mätt i headless-behållare utan GPU, så förhållandena gäller och inte
  absolutsiffrorna: 5 utfällda tomma spår 61 ms, 12 → 122, 24 → 247, 48 → 471.
  Linjärt, **≈9,5 ms per utfällt spår**.
  Två resultat som gick emot förväntan:
  - **Effekter är gratis per bildruta.** Med varje effekt i
    `TRACK_FX_REGISTRY` påslagen på varje spår låg rendertiden inom brus från
    samma låt utan någon — ibland lägre. Det är logiskt i efterhand: en
    effekt är noder i ljudgrafen plus ett chip, och en omritning rör inte
    ljudgrafen. Men frågan ställdes som om effekter var det dyra, och jag
    hade svarat likadant utan att mäta.
  - **Kostnaden är den utfällda spårraden, inte rutnätet — men det är inte
    huvudet.** 48 tomma utfällda spår: 471 ms. *Samma* 48 hopfällda:
    **12,5 ms**. Trettioåtta gånger, utan att en enda not togs bort. Den
    mätningen står; attributionen som först skrevs här ("varje huvud bygger
    om vågformsväljare, chip-rad, två reglage och en VU-mätare") var **fel**,
    och att instrumentera faserna avgjorde det. Per render vid 24 spår: bygga
    allt 81 ms, varav `buildHeader()` för alla 24 är **7 ms**; sammanfogning
    och påtvingad layout **191 ms**. Hopfällt är billigt för att
    `renderPitchTrack()` returnerar innan gutter och lane byggs, inte för att
    huvudet hoppas över. (Rust Foundrys 4428 notblock vid 7 spår: 776 ms.)
  Praktiska konsekvensen: reglaget är per-spårs-hopfällning, inte färre
  effekter. Den optimering som såg självklar ut — sluta bygga om huvuden som
  inte ändrats — är **byggd och utesluten**: en cache med 100 % träff ändrade
  rendertiden med ingenting, eftersom den cachade just den del som aldrig var
  dyr. `DESIGN.md` B.4 bär hela listan över provade och förkastade vägar
  (`content-visibility: auto`, att låta raden sitta kvar, och den fullständiga
  varianten som mätte 272 → 21 ms och ändå återställdes).
  Mätskriptet är inte incheckat; enraderen i `DESIGN.md` B.4 gör om mätningen
  på vilken maskin som helst, vilket är den varaktiga formen.

- [x] **Varje verify-steg körd mot en trasig app — hela sviten, ett steg i
  taget.** Ett test är värt att ha bara om det går sönder när det det
  beskriver går sönder. Sextiosju steg, sextiosju injektioner: en smal
  ändring i `index.html` (eller i en låtfil, eller i `icons.js`) som bryter
  precis det steget påstår, körd mot en kopia av trädet.
  **64 föll direkt. De sex som blev gröna delade sig i två högar, och den
  uppdelningen är hela behållningen:**
  - **Tre var felsiktade injektioner, inte svaga steg.** En vakt som redan är
    falsk i just det scenariot (raderarsteget tar bort en *annan* not än den
    markerade, så `state.selected.item === item` aldrig slår till). En
    `input`-lyssnare när steget skickar `click` på ett `<input type=range>`.
    En `let openPalettes = new Set()` som raden efter skriver över från
    `localStorage`. Alla tre läser som "steget biter inte" ända tills man går
    och läser koden; med rätt ankare bet de.
  - **Tre var äkta luckor, nu lagade.** Ratten läste rattens *egen* avläsning,
    som målas ur dess eget värde — en ratt som ritar om sig men aldrig anropar
    `onInput` visade 50 % medan ingenting nedströms rört sig; steget frågar
    den sparade låten nu. Masterssteget påstod att inspektorn *inte* låg på
    master, på en nyladdad sida där den aldrig legat där — halva steget var
    innehållslöst; det lägger kolumnen på master först nu. Ikonrevisionen
    jämförde PNG:er mot manifestet men aldrig mot storleken `icons.js` själv
    deklarerar, så en storlek ändrad där utan att generatorn körts om hade
    ingenting som kontrollerade den.
  **En riktig bugg föll ut, och inte i appen utan i verktygen.** `verify.js`
  och `shots.js` startar var sin dev-server på en fast port och väntar sedan
  på att porten ska svara — men `waitForHttp()` kan inte se *vems* svar den
  fick. Dör starten av `EADDRINUSE` lyckas väntan ändå, mot det som redan
  lyssnade. En körning som dödats av en timeout lämnade sin server kvar, och
  nästa batch drev den övergivna kopian av repot: fyra verdikt i rad kom
  tillbaka som "svagt steg" när injektionerna aldrig nått webbläsaren. Det som
  till slut avslöjade det var en stacktrace vars radnummer låg **ett** fel mot
  filen på disk. `requireFreePort()` i `cdp.js` gör nu en upptagen port till
  ett fel innan webbläsaren startar, och `verify.js` dödar sin server på
  `SIGINT`/`SIGTERM` så föräldralösa servrar slutar uppstå.
  **Två metodregler som kostade mest att lära sig:** verifiera injektionen
  innan du litar på verdikten — hälften av "svaga steg" var felsiktade — och
  kör en injektion i taget. En bred injektion (bort med varje glyfetikett)
  sänkte ett dussin orelaterade steg och gjorde verdikten runt sig oläsbara;
  `verify.js --only <delsträng>` finns för att en enstegskörning ska kosta en
  minut i stället för tjugo, vilket är det som gör ett-i-taget överhuvudtaget
  praktiskt.

- [x] **Fyra buggar ur en fullständig kodgenomgång — tre rapporterade, den
  fjärde föll ut ur testet för den tredje.** Genomgången läste ljudsyntes,
  låt-I/O, de glesa per-spår-kartorna, MIDI-vägarna och de fem
  Node-verktygen (`cdp.js`, `dev-server.js`, `dev.js`, `icons.js`,
  `shots.js` — rena).
  - **`scheduleDucking()` schemalade i placeringsordning, inte i tid.**
    `cancelScheduledValues(at)` sitter där för att kapa föregående slags
    release när nästa landar inuti den, men specen säger att den tar bort
    *varje* händelse vid eller efter `at` — så ett slag som nåddes efter ett
    senare raderade det senares dipp och dess release med sig. Träffar lagras
    i den ordning de placerades (`commitHit()` konkatenerar) och det kan
    finnas flera rytmspår, så ingen av looparna gav kronologisk ordning: två
    kick placerade baklänges gav **en** dipp av två. Samlas och sorteras nu
    innan något schemaläggs. Att bara räkna anropen visar ingenting — mot den
    trasiga versionen sker varje anrop, det som går förlorat är ett tidigare
    anrops *verkan* — och en offline-rendering ser den inte heller, eftersom
    den renderar vad grafen till slut råkar hålla.
  - **Instrumentpresets tappade hard sync-svepet och arpeggiohastigheten.**
    Sparandet fångade `waveform/adsr/filter/fm/duty/harmonics` men inte
    `sync` och `arpRate`, trots att båda är per-spårinställningar i samma
    Env-panel — ett sparat svep gick alltså inte att få tillbaka. Båda reser
    med preseten nu, intervallkontrollerade som låtläsaren gör
    (`SYNC_SWEEP_MAX`, `ARP_STEP_MIN`/`ARP_STEP_MAX`) eftersom de är nakna
    tal ur `localStorage`, och arpeggiohastigheten normaliseras tillbaka till
    *frånvarande* vid standardvärdet precis som dess eget reglage gör: en
    preset får inte lämna ett spår byte-olikt ett som ingen rört.
  - **Env-panelens Reset rensade fem av sju kartor.** `sync` och `arpRate`
    lades till som grupper i panelen långt efter Resets handskrivna lista.
    Kartorna heter nu `ADSR_PANEL_MAPS` på ett ställe och knappen går igenom
    den — samma regel som `SPARSE_TRACK_MAPS` håller för spara/ladda, ett
    lager ned. Arpeggio-gruppen är dessutom ovillkorlig, så den halvan gällde
    varje spår, inte bara sync-spår.
  - **Och den fjärde, som testet hittade:** Reset rensade state men panelen
    fortsatte visa de gamla siffrorna. Panelens fält målar sina egna
    avläsningar och skriver till state utan `render()`, så `rowCache` håller
    signaturen från när raden *byggdes*. Varje annan väg ett värde rör sig
    målar om på plats och förblir ärlig; Reset är den enda som för state
    tillbaka till precis det cachen säger — då matchar signaturen igen, raden
    återanvänds och panelen visar tal ingenting håller. `rowCache.delete(track)`
    före `render()`. Den inbyggda radrevisionen (`window.__rowAudit`) skrek om
    exakt det här, vilket är hur den hittades: testet var skrivet mot state och
    gick grönt på den halvan.
  **Tre nya verify-steg, alla fyra injektionerna körda en i taget:** utan
  sorteringen överlever 1 dipp av 2; utan sparfälten är `preset.sync`
  `undefined`; utan tillämpningen står spåret kvar på `{sweep: 0}`; utan
  `rowCache.delete` läser Sweep fortfarande "6.0 Hz" efter Reset.
  **Två fällor kostade en omgång var.** Autosparandet är debouncat 400 ms, så
  en naken läsning direkt efter en laddning svarar från skrivningen *före*
  den — väntan måste hänga på ett värde just den laddningen ändrar, annars
  underkänns en fix som fungerar. Och under pennan placerar ett klick i ett
  icke-aktivt spår *på den klickade cellen*: `lane.click()` utan koordinater
  la ett tredje kick på kolumn 0 och antalet gick ett över. Spåret aktiveras
  från sin rubrik i stället.

- [x] **Tio fynd ur en bredare genomgång med sju parallella granskare.**
  Granskningen delade `index.html` i fem delar och tog `verify.js`, låtfilerna,
  `help.html` och verktygen för sig; 57 fynd efter sammanslagning. De tio som
  var verifierade i koden och hade lokala orsaker är fixade här; resten ligger
  kvar som kandidater (klippöverlapp, pluck-slingans minsta fördröjning,
  eko efter seek, inspelning vid loopens söm m.fl.).
  - **Undo över en laddad låt gav en blandning av två låtar.** Laddning och Ny
    låt tömde aldrig historiken, och snapshoten täcker bara spåren och deras
    inställningar — inte namn, taktart, tonart eller masterbuss. Undo efter en
    laddning satte låt A:s stämmor under låt B:s namn. `resetHistory()` körs
    nu sist i `applySongData()` och `createNewSong()`. `timeSig` ligger i
    snapshoten, eftersom `cols` gör det: att ångra ett taktbyte satte tillbaka
    längden men inte taktarten, och låten var inte längre hela takter.
  - **Master-FX följde med till nästa låt.** `applySavedMix()` skriver bara de
    grupper filen har, och tolv av tjugo medföljande låtar har ingen alls —
    Froggy Hop spelades med Rust Foundrys sidechain, kompressor och
    downsampling. `resetMasterFx()` nollställer först, delad med Ny låt.
  - **Ett armerat spår som försvann lämnade tangentbordet armerat.** Borttaget
    spår, ångrat spår eller laddad låt: `state.recTrack` pekade på ett id som
    inget ritar, M och siffrorna var skuggade, och det som spelades hamnade i
    `state.tracks` under det id:t. `dropStaleRecTrack()` på alla tre vägarna.
  - **Overdub återuppväckte noter.** `takeItems` får allt en tagning fångar,
    men ingenting tog bort det som ett senare varv ersatte eller som raderades
    mitt i tagningen — `finishTake()` lade tillbaka det ovanpå ersättaren.
    Tagningen tar nu bara det spåret fortfarande håller.
  - **Ackordknappen markerade noter i fel spår.** Inspektören visar den valda
    noten även efter ett spårbyte, men `multiSelected` hör till det aktiva
    spåret — nästa nudge lade samma not-objekt i två spår.
    `addChordAbove()` aktiverar notens eget spår först.
  - **Marquee och Vel-lanen mätte från en frånkopplad nod.** Samma bugg som
    pennklicket redan rättat: `setActive()` bygger om raden, så en rect läst
    efteråt är nollor. Vel-lanen satte då velocity till 10 %, pan helt vänster
    eller bend −12 och committade det. Rect läses nu före aktiveringen på båda
    ställena.
  - **Automation spelades som en trappa live.** `scheduleParamAutomation()`
    rampade bara till punkter *inuti* 8-taktsblocket, så en fade längre än ett
    block stod still till gränsen och hoppade; offline-exporten, ett enda
    block, var rätt. Nu rampar varje block till kurvans värde vid sitt slut —
    och nästa block avbryter på `startAt + 1e-6` i stället för `startAt`,
    eftersom `cancelScheduledValues` tar händelser *större än eller lika med*
    tiden och annars raderade just den rampen 0,3 s innan den var klar.
  - **Mute tystade inte ett spår med volymkurva.** `gain.value = 0` lägger
    bara in en händelse bland de köade ramperna, som körde vidare uppåt.
    `applyGains()` tar under uppspelning tillbaka ramperna och schemalägger
    resten av blocket från nu, med `playChunkToCol` som nytt ankare.
  - **Play under uppspelning dubblade ljudet.** Ett dubbeltryck på mobilens ▶
    räckte. Play gör inget när det redan spelar; Record under uppspelning tar
    tillbaka det köade först, som en seek gör.
  **Nio nya verify-steg, elva injektioner en i taget, alla bet.** Två bet inte
  vid första försöket — och det var viewporten, inte stegen: sviten körs i
  750 px här, under 760-brytpunkten, så mobilspelaren döljer editorn och
  *varje* rect är nollor, både den frånkopplade och den levande. Marquee- och
  Vel-stegen körs nu på 1280 px med en kontroll att lanen faktiskt har en
  position. Samma sak förklarar sannolikt en stor del av de 29 steg som
  fallerar på den här maskinen — värt en egen omgång.

- [x] **Resten av granskningen i ett svep — och testsviten som gick att lita
  på först efter en rad.** Allt som återstod av de 57 fynden, i tre delar.
  - **Testsviten först, eftersom den var trasig på ett sätt som dolde allt
    annat.** Headless Chrome startar här i 750 px, under appens 760-brytpunkt,
    så mobilspelaren tog över: editorn, verktygsraden och flytlagret var
    `display:none` och varje rect var nollor. **Med `--window-size=1280,900`
    gick sviten från 52 fallerande steg till 3** — och alla tre var svaga
    steg som bara hade passerat för att allt mätte 0 (inspektörens höjd mot
    en fast gräns som nu mäts mot en riktig 1366×768-skärm), för att ett
    tidigare steg lämnat en palett öppen i `localStorage`, eller för att
    Windows lämnar urklipp med CRLF. Samtidigt: ett konsolfel fäller nu
    *det* steg där det uppstod, `fresh()` tömmer `localStorage`, och
    `--only` utan träff är ett fel i stället för en grön körning av noll steg.
  - **App-fixarna**, tjugotre stycken. De med mest att säga:
    - **Pluck var falskt på varje ton, inte bara de höga.** Slingan var en
      DelayNode i en återkopplingscykel, och Chromium lägger till ett render
      quantum (128 samples) på den. Uppmätt vid 48 kHz: 110 Hz ringde på
      84,5 Hz, 440 på 200, 880 på 258. Granskningen trodde att bara toner över
      ~F#4 var drabbade; mätningen sa annat. Nu räknas samma slinga i JS till
      en buffer per tonhöjd och samplingsfrekvens, och tonhöjden styrs av
      `playbackRate`. Två saker kostade en omgång var: lågpassfiltret i
      slingan har egen fasfördröjning (~3,6 samples vid D5), så en okorrigerad
      slinga låg 68 cent lågt — nu dras den av, kvar är 6 cent, vilket är
      autokorrelationens upplösning; och den gamla nivåkalibreringen byggde
      på felet — en slinga som ringde lägre än den var stämd avklingade
      långsammare, så crest factor hölls nere av en slump. Med rätt tonhöjd
      krävdes en ny excitation (en period lågpassat brus, klassisk KS) och
      en ny `PLUCK_LEVEL` för att hamna i nivåstegets band.
    - **Klippfönster kunde överlappa.** Ett föräldralöst fönster avrundat
      till hela kolumner räckte in i nästa klipp, och nästa `setClips()`
      kapade det och dolde noterna det tagit över. Nu begränsas det av
      grannarna.
    - **Armbyte mitt i en tagning, en tagning som når låtens slut, och
      sista 0,3 s före loopens söm.** Nästa varv schemaläggs 0,3 s tidigt
      och flyttade klockans ankare direkt, så det som spelades där hamnade
      före `loopStart`. `ctxTimeToCol()` använder det föregående ankaret tills
      det nya faktiskt börjar — samma funktion ritar nu spelhuvudet, som
      tidigare hoppade tillbaka för tidigt varje varv.
    - **Eko och reverb spökade efter en seek**: noter schemalagda för den
      gamla positionen skickade rakt in i kanalens buss, förbi det som tonas
      ned. Varje generation av voice-in har nu egna send-kranar som pensioneras
      med den; svansar som redan är i bussen klingar ut som förut.
    - **Duck över en blockgräns** tappade sin release; nästa block fortsätter
      nu en pågående release i stället för att nollställa.
    - **Radcachen**, generellt: varje rad som byggs får en `input`/`change`-
      lyssnare som släpper cacheposten. Förra omgångens Reset-fix var ett
      specialfall; harmonics-snabbknappar och omladdade presets hade samma fel.
    - Resten: transponering av en del av ett ackord åt upp den omarkerade
      tonen; taktbyte kortade låten (avrundas nu uppåt); storleksändring
      staplade noter av en tonhöjd; Region repeat och MIDI-import gick förbi
      kollisionsreglerna, och MIDI-importen tappade en omslagen not
      (FIFO per tangent nu); export som kod gjorde ackord till arpeggion
      (reduceras nu till en stämma, med en varning i koden); rytm-nudge
      flyttade sena slag; Vel-draget saknade `pointercancel`; duplicering
      tappade klipp; `grid` validerades inte; formant återställdes inte vid
      undo; `sawTriWave` nollställdes aldrig; duty- och ADSR-väljare visade
      fel värden; `MIDI_MIN` sänkt till E1 för Three Voices basgång.
  - **Låtdata, dokumentation och verktyg.** Neon Cathedral hade bends
    skrivna som halvtoner i ett fält som är Hz (mässingen gled mot −1 Hz),
    Techno åtta dubbla virveltrummor, Cinematic överlappande hornnoter;
    `auditBundledSongs` fångar nu alla tre plus kit/sync/arpRate — kontrollerat
    mot originalfilerna. `help.html` och README påstod att inspelningen
    snappar, räknade 8 presets av 9 och 9 låtar av 20. `dev-server.js`
    kraschade på `%E0%A4%A` och `%00` och serverade `.git/` till nätverket.
  **Tjugo injektioner, en i taget, alla bet — tre först efter att stegen
  skrivits om.** Klippsteget snappade noten till kolumn 8, alltså *in i*
  klippet, så inget föräldralöst fönster uppstod; armbytessteget testade det
  förra omgångens filter redan skyddade mot; sömsteget höll ett tempo som
  inte slog igenom. Utöver det skärptes de svaga stegen granskningen hittade:
  shaker-kontrollen i Rock (Rock har ingen shaker), merge-kontrollen i Timing
  (noterna låg aldrig på samma rad), `vel: 1`-återställningen, "högst ett"
  tabbstopp som tillät noll, ett förankrat reggae-regex som aldrig matchade
  en accentuerad kick, pitch-taket som aldrig kontrollerade att det nått
  taket, seed-steget som bara jämförde en av två buffrar, och läckagesteget
  vars handskrivna lista hade halkat efter `SPARSE_TRACK_MAPS`.
  **Inte täckt av något steg:** eko efter seek, formant vid undo och Region
  repeat — de två första kräver att man följer ljudgrafen live, den tredje
  att loopintervallet sätts genom handtagen. Läst och resonerat, inte mätt.

- [x] **"Cedar Nocturne" — nylonsträngad gitarr i fingerstyle, och en
  nivåregression i pluck som låten hittade.** Ett eget stycke i a-moll, 6/8,
  88 BPM, 33 takter (intro, A, B som öppnar mot C-dur och klättrar till höga
  B, A′ tystare, avslutning som klingar ut i ett rullat Am(add9)). Lagt som en
  högerhand spelar: tre stämmor, alla `pluck` — tummen på basen, fingrarna i
  ett p-i-m-a-m-i-mönster, melodin ovanpå där a-fingret tar den (och
  arpeggiot lämnar just den åttondelen åt den). Nylonkaraktären är ett mörkt
  lågpass per stämma (1400/2200/2600 Hz), en liten filterkontur i anslaget och
  lite rumsreverb. Genererad av ett skript, inte handskriven JSON.
  **Nivåerna är uppmätta, inte gissade:** varje låt renderades genom appens
  egen WAV-export och mättes. Det avslöjade att förra svepets pluck-
  kalibrering var fel för riktiga låtar: kalibrerad mot nivåstegets *enda*
  testton blev pluck ungefär 4 dB varmare i musik, och **Vowel & String gick
  från −5,1 dBFS topp (före omskrivningen) till +2,0 — den klippte**. Tonen
  var rätt, nivån inte. Mjukare excitation (lågpasskoefficient 0,35 → 0,2,
  vilket också ger ett mörkare anslag) och `PLUCK_LEVEL` 3,5 → 2,3 tar Vowel &
  String till −1,4 dBFS och Cedar Nocturne till −1,0. Nivåsteget fick ett eget
  RMS-golv för pluck (−10 dB mot −7) av samma skäl som det redan hade ett eget
  toppband: en knäppt sträng avklingar under noten. Den gamla slingan klarade
  −7 bara för att den ringde falskt och därför avklingade långsammare.
  Samma helkörning fällde också min egen humanize-kontroll från svepet: pennan
  lämnade sista noten markerad, så Timing humaniserade bara den, och den blev
  kvar på gridet i ungefär ett fall av tio. Steget avmarkerar nu och kör om
  humanize tills något faktiskt flyttats.
