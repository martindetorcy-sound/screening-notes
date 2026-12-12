// swift-tools-version:5.9
// Screening Host: the Mac side of a screening session. Reads the MTC that Pro Tools (or any
// program) sends on the Mac's IAC bus and shares the TC with the phones on the same wifi.
import PackageDescription

let package = Package(
    name: "ScreeningHost",
    platforms: [.macOS(.v12)],
    products: [
        .executable(name: "ScreeningHost", targets: ["ScreeningHost"]),
    ],
    targets: [
        // Pure logic (MTC decoding, timecode labels, play/stop state): no Apple frameworks, unit-tested.
        .target(name: "TCCore"),
        .executableTarget(name: "ScreeningHost", dependencies: ["TCCore"]),
        .testTarget(name: "TCCoreTests", dependencies: ["TCCore"]),
    ]
)
