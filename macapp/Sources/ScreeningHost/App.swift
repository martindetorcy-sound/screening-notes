import AppKit
import SwiftUI
import TCCore

@main
struct ScreeningHostApp: App {
    @StateObject private var host = SessionHost()

    var body: some Scene {
        WindowGroup("Screening Host") {
            ContentView()
                .environmentObject(host)
                .onAppear { host.start() }
                .frame(minWidth: 620, minHeight: 520)
        }
    }
}

struct ContentView: View {
    @EnvironmentObject var host: SessionHost
    @State private var showHelp = false

    var body: some View {
        HStack(alignment: .top, spacing: 24) {
            VStack(alignment: .leading, spacing: 14) {
                Text(host.tcText)
                    .font(.system(size: 54, weight: .light, design: .monospaced))
                    .foregroundColor(host.playing ? .primary : .secondary)
                HStack(spacing: 8) {
                    Circle().fill(host.playing ? Color.green : (host.hasTC ? Color.orange : Color.gray)).frame(width: 10, height: 10)
                    Text(statusText).foregroundColor(.secondary)
                }

                Picker("Fps", selection: $host.rateKey) {
                    Text(host.mtcRateLabel.isEmpty ? "Auto (selon le MTC)" : "Auto (MTC : \(host.mtcRateLabel))").tag("auto")
                    ForEach(Rate.all, id: \.key) { r in Text("\(r.label) fps").tag(r.key) }
                }
                .frame(maxWidth: 320)
                Text("Le MTC ne distingue pas 23,976 de 24, ni 29,97 NDF de 30 : choisis le fps de la session si c'est l'un de ceux-là.")
                    .font(.caption).foregroundColor(.secondary).fixedSize(horizontal: false, vertical: true)

                TextField("Nom de la séance", text: $host.sessionName).frame(maxWidth: 320)

                Divider()
                Text("Téléphones (\(host.phones.count))").font(.headline)
                if host.phones.isEmpty {
                    Text("Aucun pour l'instant. Scanne le QR code avec l'appareil photo du téléphone, sur le même wifi.")
                        .foregroundColor(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                ForEach(host.phones) { p in
                    HStack {
                        Text(p.name.isEmpty ? p.address : (p.code.isEmpty ? p.name : "\(p.name) (\(p.code))"))
                        Spacer()
                        Text(p.rtt.map { "wifi \($0) ms" } ?? "…").foregroundColor(.secondary)
                    }.frame(maxWidth: 320)
                }
                if !host.error.isEmpty {
                    Text(host.error).foregroundColor(.red).fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Button("Régler Pro Tools pour envoyer le MTC") { showHelp.toggle() }
                if showHelp { HelpView() }
            }
            VStack(spacing: 10) {
                if let img = host.qr {
                    Image(nsImage: img).interpolation(.none).resizable().frame(width: 220, height: 220)
                }
                Text(host.url).font(.system(.body, design: .monospaced)).textSelection(.enabled)
                Text("Le téléphone ouvre cette adresse et suit le TC.").font(.caption).foregroundColor(.secondary)
            }
        }
        .padding(24)
    }

    var statusText: String {
        if !host.hasTC {
            return host.sources.isEmpty ? "Aucune source MIDI. Active le bus IAC (voir l'aide)." : "Pas encore de MTC reçu (sources : \(host.sources.joined(separator: ", ")))"
        }
        let state = host.playing ? "lecture" : "arrêt"
        return host.mtcSource.isEmpty ? state : "\(state) · MTC de \(host.mtcSource)"
    }
}

struct HelpView: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("1. Configuration audio et MIDI (dans Applications > Utilitaires) : Fenêtre > Afficher le studio MIDI, double-clic sur Gestionnaire IAC, cocher « Le gestionnaire est en ligne ».")
            Text("2. Pro Tools : Setup > Peripherals > Synchronization, MTC Generator Port = IAC Driver Bus 1.")
            Text("3. Pro Tools : allumer le bouton MTC (Generate MIDI Time Code) dans la zone Synchronization de la barre du haut. Si elle n'y est pas : clic droit sur la barre, cocher Synchronization.")
            Text("4. Lance la lecture : le TC s'affiche ici et sur les téléphones.")
        }
        .font(.caption)
        .fixedSize(horizontal: false, vertical: true)
    }
}
