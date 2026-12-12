# Screening Notes

Web app (PWA) pour taper des notes pendant un screening, avec un timecode par note. Interface en français, anglais et espagnol (FR / EN / ES sur l'écran d'accueil).

**Ouvrir :** https://martindetorcy-sound.github.io/screening-notes/ dans Safari (iPhone) ou Chrome (Android), puis « Ajouter à l'écran d'accueil ».

**Manuel d’utilisation (FR / EN / ES) :** https://martindetorcy-sound.github.io/screening-notes/manuel/

## Pendant le screening
1. Saisir le **TC de synchro** (un TC visible à l'image) et le fps du projet, puis **START SCREENING** (en haut de l'écran).
2. Toucher **SYNC** quand ce TC apparaît à l'image : le TC se met à défiler.
3. L'écran est noir et sombre (luminosité réglée sur l'écran d'accueil). En haut : le TC, **RESYNC** dessous (nouvelle synchro sur un TC visible à l'image), **stop** à droite (maintenir 1,5 s).
   **Synchro par photo** (en attente de synchro ou dans RESYNC) : le TC dans le cadre de visée ; l'app lit l'image de la caméra en continu (Tesseract.js, fichiers dans `ocr/`, gardés hors ligne) et synchronise seule quand la lecture est sûre (deux traitements d'image d'accord, ou deux images d'accord avec le temps écoulé). Sinon : déclencheur, puis TC à vérifier ou taper avant SYNC.
4. Champ de note + 3 pages de 16 raccourcis (boutons 1 / 2 / 3 ; la 3e pour l'étalonnage, en anglais) + clavier. La note prend le TC du premier caractère ou raccourci, et se valide avec Entrée (ou ✓). Appui de 2 s sur une case pour la modifier.

Le TC suit l'horloge du téléphone : il reste juste si l'écran se verrouille, et un screening interrompu peut être repris en rouvrant l'app.

## Après
- **Partager le CSV** (WhatsApp, mail, AirDrop…) : en tête une seule fois Titre, Fps, Code, Auteur (une ligne chacun), une ligne vide, puis une ligne par note avec les colonnes TC, Note, Corrige (X si la note est cochée comme corrigée). Séparateur `;` en FR/ES, `,` en EN. La page Markers et l’app Mac retrouvent les colonnes par leur nom et lisent aussi les CSV des versions précédentes.
- **Partager le texte** : la liste « TC  note » en message.
- Les exports sont en ASCII simple (sans accents ni guillemets typographiques) pour Pro Tools, DaVinci et Excel.
- **Ajuster la synchro** : décaler tous les TC d'une ou plusieurs images.

## Rassembler les CSV et créer les markers
- Page **Screening Markers** (`markers/`, https://martindetorcy-sound.github.io/screening-notes/markers/) : on y dépose les CSV de chaque personne. Elle affiche toutes les notes par TC et exporte un CSV de toutes les notes, et un EDL de markers pour DaVinci Resolve (Timeline → Import → Timeline Markers from EDL).
- App Mac **Screening Markers** (`mac/`, https://martindetorcy-sound.github.io/screening-notes/mac/) : on dépose les CSV dessus (ceux de chacun, ou le CSV de toutes les notes) avec la session Pro Tools ouverte ; elle crée un marker par note (sans couleur) qui commence par le code de la personne, via le Pro Tools Scripting SDK d'Avid (PTSL, Pro Tools 2023.3+). Aucune installation à part : JavaScript for Automation + curl, déjà présents sur macOS.

## Séance avec le Mac : le TC de Pro Tools sur les téléphones (en test)
App Mac **Screening Host** (`macapp/`, Swift) : elle lit le MTC que Pro Tools envoie sur le bus IAC du Mac et le partage aux téléphones du même wifi.
- Télécharger : release « screening-host » du dépôt (ScreeningHost.zip), dézipper, clic droit > Ouvrir la première fois (app non notarisée).
- Pro Tools : Setup > Peripherals > Synchronization, MTC Generator Port = IAC Driver Bus 1, et bouton MTC allumé. Le bus IAC s'active dans Configuration audio et MIDI (Gestionnaire IAC, « Le gestionnaire est en ligne »).
- Le téléphone scanne le QR code affiché par l'app Mac : il ouvre l'app servie par le Mac (`http://<ip du Mac>:8765/`). START SCREENING suit alors le TC du Mac, sans SYNC : le TC s'arrête quand Pro Tools s'arrête et saute avec lui.
- Le téléphone mesure l'écart entre son horloge et celle du Mac, puis fait tourner le TC lui-même (précision visée : 0,5 s ; en simulation avec un wifi qui retarde de 20 à 250 ms : 1 image). Protocole : `macapp/PROTOCOL.md`.
- Les notes prises ainsi sont gardées sur cette adresse (pas sur celle de GitHub Pages) : exporter le CSV comme d'habitude.

## Sync Check (boîte à outils post-prod)
App séparée dans `sync/` : https://martindetorcy-sound.github.io/screening-notes/sync/
On filme un pop (flash + bip) avec le téléphone, l'app mesure le décalage image/son (ms et images au fps du projet) et dit SYNCHRO / LIMITE / DÉSYNCHRO.
- Image : luminosité de chaque image lue pendant la lecture (`requestVideoFrameCallback`), milieu du flash pondéré par la lumière. Son : piste audio décodée, début du bip à l'échantillon. Flash et bip d'un pop durent le même temps, on compare donc leurs milieux.
- Calibration : `sync/calibration.mp4` (30 i/s, 8 pops de 2 images toutes les 2 s) passée sur le Mac et filmée ; le décalage propre du téléphone est gardé par fps caméra et retiré des mesures.
- Compensation optionnelle de la distance aux enceintes (2,9 ms/m).

## Technique
Fichiers statiques, sans build. `app.js` (interface, notes, exports), `seance.js` (séance tenue par le Mac), `tc.js` (timecode, y compris drop-frame), `clean.js` (texte en ASCII pour les exports), `i18n.js` (textes), `sw.js` (hors ligne).
