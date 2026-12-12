// Original two- and three-colour illustrations for the study. All coordinates
// describe a 240-unit printing plate, also used for the square record sleeves.
export const coverArt = (() => {
  let serial = 0;
  const ink = "#14272a",
    ivory = "#ffedc6",
    sun = "#efb549",
    cherry = "#ab332b";
  const themes = [
    ["#132e40", "#ffefc6", "#e9ac57"],
    ["#eab570", "#542b27", "#8a351f"],
    ["#16475a", "#fae8be", "#f2c271"],
    ["#ae4129", "#fff0cd", "#ffe0a0"],
    ["#f5e1b0", "#ae3026", "#234549"],
    ["#16483c", "#f9dc8d", "#fcf0c4"],
    ["#cc4027", "#ffe7b3", "#241f1d"],
    ["#eeddb2", "#9d2a2d", "#385445"],
    ["#222846", "#f7c36e", "#ece2be"],
    ["#e1aa45", "#173633", "#672a20"],
    ["#133f39", "#f9d28a", "#e4ab58"],
    ["#86b5b7", "#153740", "#782e21"],
  ];
  const escape = (s) =>
    String(s)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("");
  const p = (d, fill, extra = "") =>
    '<path d="' + d + '" fill="' + fill + '" ' + extra + "/>";
  const line = (d, c, w = 1, opt = "") =>
    p(d, "none", 'stroke="' + c + '" stroke-width="' + w + '" ' + opt);
  const c = (x, y, r, col, opt = "") =>
    '<circle cx="' +
    x +
    '" cy="' +
    y +
    '" r="' +
    r +
    '" fill="' +
    col +
    '" ' +
    opt +
    "/>";
  const oval = (x, y, rx, ry, col) =>
    '<ellipse cx="' +
    x +
    '" cy="' +
    y +
    '" rx="' +
    rx +
    '" ry="' +
    ry +
    '" fill="' +
    col +
    '"/>';
  const g = (t, body, opt = "") =>
    '<g transform="' + t + '" ' + opt + ">" + body + "</g>";
  const at = (x, y, s, body, angle = 0) =>
    g(
      "translate(" + x + " " + y + ") rotate(" + angle + ") scale(" + s + ")",
      body,
    );
  const stroke = (color, w = 1) =>
    'stroke="' + color + '" stroke-width="' + w + '"';
  const diamond = (x, y, s, col) =>
    p(
      "M" +
        x +
        " " +
        (y - s) +
        "l" +
        s +
        " " +
        s +
        " -" +
        s +
        " " +
        s +
        " -" +
        s +
        " -" +
        s +
        "Z",
      col,
    );
  const birds = (col) =>
    p(
      "M0 0q10 -2 14 5 6-9 18-8-10 2-18 12Q7 2 0 0M30 14q6-2 10 2 3-6 11-6-7 3-11 9-5-4-10-5",
      col,
    );
  const stars = (col) =>
    p(
      "M12 37l1 4 4 1-4 1-1 4-1-4-4-1 4-1ZM65 10l1.5 6 5 1.5-5 1.5L65 25l-1.5-6-5-1.5 5-1.5ZM208 23l1 5 5 1-5 1-1 5-1-5-5-1 5-1ZM120 41l1 3 3 1-3 1-1 3-1-3-3-1 3-1Z",
      col,
    ) +
    many(16, (i) =>
      c((i * 101 + 19) % 255, (i * 17 + 2) % 78, i % 4 === 0 ? 1.35 : 0.8, col),
    );
  const ripples = (y, col, count = 16) =>
    line(
      many(
        count,
        (i) =>
          "M" +
          (((i * 59) % 238) - 8) +
          " " +
          (y + ((i * 11) % 45)) +
          "h" +
          ((i % 4) * 6 + 8),
      ),
      col,
      1.3,
    );
  const hatching = (n, x, y, w, col, angle = 0) =>
    at(
      x,
      y,
      1,
      line(
        many(n, (i) => "M0 " + i * 3 + "h" + (w - ((i * 13) % 12))),
        col,
        0.8,
      ),
      angle,
    );
  const fir = (x, y, h, col) =>
    at(
      x,
      y,
      +(h / 100).toFixed(2),
      p(
        "M-3 0v-13l-22 3 11-15-9 3 14-20-11 5 12-20-8 4 10-18-5 2 7-14 4-17 5 19 6 13-5-2 11 18-8-4 12 20-10-5 14 20-10-3 13 15-25-4V0Z",
        col,
      ),
    );
  const forest = (y, col, h = 23) =>
    p("M-50 " + y + "H290V262H-50Z", col) +
    many(21, (i) => fir(i * 16 - 40, y + 2, h + ((i * 29) % 28), col));
  const crest = (y, col, foam) =>
    p("M-60 " + y + many(11, () => "q17-17 30 0") + "V260H-60Z", col) +
    line("M-60 " + (y + 3) + many(11, () => "q16-16 30 0"), foam, 1.7);
  const clouds = (x, y, s, col) =>
    at(
      x,
      y,
      s,
      p("M-23 5q2-8 15-7 12-19 26-2 17-5 21 6 16-2 23 4H-38q3-4 15-1Z", col),
    );
  const plate = [
    () => {
      const deep = "#102731";
      return (
        stars("#e9ce92") +
        c(163, 71, 54, "#e4a64c") +
        hatching(5, 126, 93, 77, "#bf6c34") +
        p(
          "M-40 148 Q6 105 43 119Q84 87 136 126Q176 77 278 108V260H-40Z",
          "#2a646b",
        ) +
        p(
          "M12 129q11-15 31-22-13-3-28-23 19 1 35 11 7-12 23-21 1 15-12 30 9 5 25 6Q119 51 196 47q24-2 23 26l-1 22q-5 13-42 17-22 40-74 47-48 3-76-14Z",
          deep,
          stroke(ivory, 2.1),
        ) +
        p("M79 120Q116 58 201 51 133 65 112 104Z", "#295462") +
        p("M87 143q50-23 75-41 11 9 55-10-14 30-72 54Z", "#ebd5a1") +
        line("M158 97q18 10 61-11M99 118q-27 9-40 36 22-2 38-11", ivory, 2.1) +
        line(
          "M156 106q-21 21-52 33m61-32q-16 23-50 32m61-33q-13 18-41 30m52-33q-10 12-32 25m42-27q-8 10-24 16",
          deep,
          1.7,
        ) +
        c(151, 95, 3, ivory) +
        c(151, 95, 1.5, deep) +
        line(
          "M156 59Q137 22 99 36m56 20q-5-36-37-38m40 37q-4-23 7-33",
          ivory,
          1.8,
        ) +
        crest(154, "#28646a", ivory) +
        g("translate(-10 0)", crest(171, "#143d4c", "#6daca6")) +
        crest(189, deep, "#d3b475") +
        ripples(190, "#32616a")
      );
    },
    () => {
      const red = "#b93e27",
        rust = "#712f24";
      return (
        c(142, 94, 81, "#f6d595") +
        clouds(29, 65, 0.95, ivory) +
        clouds(192, 106, 1.05, ivory) +
        at(189, 38, 0.8, birds(rust)) +
        p(
          "M-45 164Q-8 148 13 153Q77 125 125 155Q194 97 289 146V255H-45Z",
          "#c46b44",
        ) +
        p(
          "M-40 167l20-18 28 18v-12h8v-8h7v8h8v13h25v-15l22-12 22 12v27h21v-15h21v-9h12v-19l6-16 7 18v20h10v9h16v-26l12-10 14 10v20h21l18-11 26 17v75H-40Z",
          rust,
        ) +
        many(5, (i) => p("M" + (i * 9 + 58) + " 158v8h4v-8Z", sun)) +
        p("M-40 199q108-27 194-13 72-19 127-11v76H-40Z", "#42312c") +
        line("M86 102l15 32 15 1 16-32m-40 0 14 32m19-34-13 35", rust, 2) +
        p(
          "M108 0C57 0 40 46 65 80L91 113H126L151 80C178 41 151 0 108 0Z",
          red,
          stroke(rust, 2),
        ) +
        p(
          "M108 1C74 4 61 45 78 81L96 112H103C84 47 93 10 108 1M110 1C144 6 155 44 139 81L120 112H113C132 47 123 10 110 1",
          ivory,
        ) +
        p("M55 48Q109 64 162 48l-2 16Q108 80 57 64Z", "#205353") +
        g(
          "translate(0 1)",
          line("M55 48Q109 64 162 48M57 63Q108 80 160 63", sun, 2),
        ) +
        many(8, (i) =>
          diamond(64 + i * 13, 64 - (i - 3.5) ** 2 * 0.57, 3.7, sun),
        ) +
        line("M61 68q12 22 20 4 12 23 27 3 16 20 27-2 11 15 20-4", rust, 1.8) +
        p("M91 108h35v7H91zm7 24h21l-3 14h-15Z", "#593728") +
        line("M100 136h17m-16 5h15", sun, 1.7) +
        at(2, 102, 0.67, birds("#653022"))
      );
    },
    () => {
      const dark = "#0d2837";
      return (
        stars("#f7d38c") +
        c(159, 68, 55, "#f5dd9b") +
        line(
          "M-50 93h130m-88-5h106m40-29h95m-18-5h72m-70-5h38M-25 48h87m-39 4h55",
          "#75a5a0",
          1.6,
        ) +
        p(
          "M-50 113H6V95H23v7h7V87l13-7 11 7v11h17V84h15v11h20V79h9v18h18V82h6v-9h12v8h3v13h15V83l16-8 16 8v6h22V79h18v18h45V260H-50Z",
          "#3f797c",
        ) +
        p(
          "M-45 110H38v-9h7v-6h14v-6h7v-7h7V71l4-9 3-32 3 32 4 9v11h6v7h9v6h18v9h12v-7h12v-6h9q2-19 12-19 10 0 12 19h8v10h10V84l14-7 13 8v19h6v-9h53V260H-45Z",
          dark,
        ) +
        line("M80 60V12m-3 4h6m-3 2 7 2-7 2m85 53V64", sun, 1.3) +
        p("M73 72l7-14 7 14ZM70 84h20v2H70Zm83 5q12-28 24 0Z", sun) +
        line(
          many(
            27,
            (i) => "M" + i * 9 + " " + (i > 6 && i < 11 ? 95 : 105) + "v6",
          ),
          "#f5c167",
          3,
        ) +
        p("M-50 120H285V260H-50Z", "#27717b") +
        ripples(125, "#a3ccc0", 25) +
        many(13, (i) =>
          line(
            "M" +
              (155 - ((i * 7) % 23)) +
              " " +
              (124 + i * 4) +
              "h" +
              (21 + ((i * 19) % 28)),
            i % 2 ? "#e7bd6e" : "#ffe9af",
            1.9,
          ),
        ) +
        p(
          "M-40 121Q59 112 281 148v9q-70-15-88 8l-11-2q-28-32-87-8l-17-1q-16-26-118-8Z",
          dark,
        ) +
        line("M-38 120Q69 112 284 148", sun, 2) +
        many(5, (i) =>
          at(
            i * 55 + 6,
            117 + i * i * 1.2,
            1,
            line("M0 0V-24", dark, 2.1) +
              p("M-4-27h8l-2 7h-4Z", "#f8c870", stroke(dark, 1.6)),
          ),
        ) +
        p("M-40 211l84-30 51 10 78 8 100-15v66H-40Z", dark) +
        ripples(156, "#0f414c")
      );
    },
    () => {
      const dark = "#18332f";
      return (
        c(118, 77, 74, "#f6da9c") +
        line("M-30 68H76M2 60h50m109-3h105M176 52h54", "#ca643f", 1.5) +
        p(
          "M-44 139L26 65l32 14 48-47 16 17 14-12 33 44 32-26 84 77v109H-44Z",
          "#466969",
        ) +
        p(
          "M26 65L3 97l27-16 16 15-4-18 16 1-32-14M106 32L52 88l37-15 5 10 8-23 6 9 8-14 27 43-6-37 19 12-20-36-14 12ZM201 55l-44 50 43-27 14 25-3-25 30 18Z",
          ivory,
        ) +
        p(
          "M106 32L87 86l-12 6-3 11-14 6-34 34h124l-36-55 1-12-14 8Z",
          "#274e4a",
        ) +
        forest(157, "#345653", 20) +
        forest(194, dark, 34) +
        p(
          "M-50 175l66 4 46-18 43 1 18-6 26-1 21 10-34 18-36 2-9 15-23 2-10 34H-50Z",
          "#f0d49c",
        ) +
        p("M-50 183l67 3 42-18 49 1 24-8 31 2-42 24-9 22-19 23H-50Z", dark) +
        p(
          "M128 157l-6-17-15-2-9 14-1 6h-6l5-16-5-1q-12 0-17 6 2-9 13-14l12-8 18-1 9-7 4-13 2 7 6-7 13-8-5 12-7 4-3 14-7 10 4 17 5 3Z",
          "#122925",
        ) +
        fir(16, 179, 109, "#122925") +
        fir(221, 211, 121, "#122925") +
        fir(196, 209, 74, "#122925") +
        at(173, 21, 0.62, birds(dark))
      );
    },
    () => {
      const blue = "#20454d";
      return (
        c(158, 86, 63, "#e3ad52") +
        clouds(19, 97, 1, "#fcf1cf") +
        clouds(210, 57, 0.9, "#ffebbe") +
        at(14, 26, 0.94, birds(blue)) +
        at(180, 3, 0.55, birds(blue)) +
        p(
          "M-44 147l28-32 30 4 24-13 54 44 89-18 55-34 54 28V255H-44Z",
          "#63888b",
        ) +
        p("M-44 148Q21 126 118 145T290 136V260H-44Z", "#2f717a") +
        ripples(142, ivory) +
        line(
          "M120 4v153m44-106v102M81 52v105M17 132l208 20M120 16L32 147M120 16l72 137m-27-94 52 91",
          blue,
          2,
        ) +
        p(
          "M118 17Q109 72 51 128L114 135Q99 88 118 17M126 23Q150 67 153 131l-27 2Q137 89 126 23M76 65L27 132l31-7ZM169 62l38 74-33-3q8-25-5-71Z",
          "#b52a24",
        ) +
        p(
          "M116 33Q89 98 67 121l34 5Q89 104 116 33M128 43l20 78h-12Q142 102 128 43M167 64L143 104l20 22Z",
          "#db492c",
        ) +
        p("M119 6Q108 1 97 9l-15 2q8 5 16 3l19 1ZM164 52l-25 6 23 4Z", cherry) +
        p("M26 135l45 10h26v-5h44v7h37v-8h19v9l26 3-29 19-106-1-33-9Z", blue) +
        line("M45 144l29 8 133 4", ivory, 2) +
        many(10, (i) => c(85 + 11 * i, 160, 1.6, "#d9a64c")) +
        crest(175, "#205562", ivory) +
        g("translate(-12 0)", crest(194, blue, "#86b8ac")) +
        ripples(196, "#e3aa5e")
      );
    },
    () => {
      const dark = "#0c2928";
      const palm = () =>
        p("M-5 120Q21 57 0 0Q28 46 7 120Z", dark) +
        many(7, (i) =>
          g(
            "rotate(" + (-125 + 40 * i) + ")",
            p("M0 0Q29-25 59 7L42 0l5 6-15-9 3 5-14-5 3 4Z", dark),
          ),
        );
      return (
        c(122, 99, 89, "#e4a849") +
        clouds(163, 20, 0.9, "#f5ce7a") +
        p(
          "M-37 164l70-36 44-37 21-41 23-2 33 43 34 14 29 30 66 14v95H-37Z",
          "#a7452b",
        ) +
        p(
          "M-50 147L8 118l62-28 8 18 19-48-7 45 22-34 30 42-11-35 26 22 15 30 34 9 37-11 37 38v87H-45Z",
          "#456548",
        ) +
        p(
          "M98 55Q58 41 74 30 46 33 51 14q6-11 21-5c9-15 40-6 26 10q32-3 18 17l-17-4 17 21Z",
          "#eecf8d",
        ) +
        p("M-50 153q99-23 151-17 102-4 182 13v102H-50Z", "#368481") +
        ripples(145, "#dab85f", 29) +
        p("M-44 175Q4 130 86 166q53 49 204-6v96H-44Z", dark) +
        at(49, 78, 0.92, palm(), 10) +
        at(197, 54, 1.12, palm(), -9) +
        at(174, 106, 0.72, palm(), -29) +
        at(121, 164, 0.48, birds(ink)) +
        at(152, 47, 0.76, birds(ink))
      );
    },
    () => {
      const dark = "#211f21";
      const tripod =
        p(
          "M-17 7L-42 32l-9 73 16-70 24-16L-8 13 3 62l-6 43L9 60 8 19 26 37l16 67-8-73-19-22Z",
          dark,
        ) +
        p("M-33 10Q-22-28 7-21 32-16 36 7L8 22H-13Z", dark) +
        p("M-28 5Q-5-6 32 0 10 9-28 5", "#fa8b40") +
        c(-10, 3, 5, ivory) +
        line(
          "M-8-18l-8-15M0-16l7-18m-23 45q-27 33 1 42m30-39q14 27-1 54m-25-48q-15 12 1 25",
          dark,
          1.3,
        );
      return (
        c(166, 80, 67, "#f0b852") +
        c(46, 35, 22, "#91372b") +
        p("M-32 143L192 34 26 150ZM33 171L266 96 148 172Z", "#f9cc70") +
        at(188, 112, 0.62, tripod) +
        at(27, 124, 0.46, tripod) +
        at(110, 62, 1.34, tripod) +
        p(
          "M-44 198L2 177l6-27 13-5-2 29 23 2 10-10 5 22 9-13 2 5 15-2 19 14 14-27 14 16 8-15 12 12 14-3 3-25 12 25 13-3 13 3 19-26 6-29 10 32 8-12 22 22v90H-44Z",
          dark,
        ) +
        line("M-27 198l306-26m-249 34 173-11", "#e54c2b", 2)
      );
    },
    () => {
      const green = "#244e42";
      const leaf =
        p("M0 0Q-14-20 0-46Q28-17 0 0Z", green) +
        line("M1-1v-37M1-22l-7-8m7 14 9-12", "#c3b771", 1);
      const fruit =
        p("M0 0C-35-17-32 35-1 41 29 35 31-14 0 0Z", "#aa2a28") +
        p("M0 40Q16 26 13-1C32 3 26 34 0 40", "#752128") +
        oval(-9, 10, 4, 6, "#eb7854");
      const blossom =
        many(5, (i) =>
          g(
            "rotate(" + i * 72 + ")",
            p(
              "M0 0Q-15-16-5-20l5 2 5-2Q15-15 0 0Z",
              "#fff5d7",
              stroke("#c37252", 0.7),
            ),
          ),
        ) +
        c(0, 0, 6, sun) +
        many(6, (i) => g("rotate(" + i * 60 + ")", c(0, -7, 1.8, cherry)));
      return (
        c(120, 101, 83, "#d7bc83") +
        c(120, 101, 77, "#e4ca91") +
        p("M-56 153Q78 34 286 6L212 31 87 81 16 119-50 175Z", "#65412e") +
        line(
          "M75 78Q123 45 117 5M91 70q-8 50 31 74M91 70q-21 18-26 64M161 45q-18 48-3 60m4-59q15 47 49 60M12 105Q24 67 2 51",
          green,
          3,
        ) +
        [
          [49, 87, -57],
          [68, 79, -25],
          [106, 53, -79],
          [112, 42, -41],
          [136, 51, 17],
          [164, 43, 72],
          [182, 51, 125],
          [60, 85, 172],
          [201, 37, 135],
          [31, 130, 204],
          [107, 66, 142],
          [135, 51, 206],
          [175, 41, 38],
          [20, 92, -11],
        ]
          .map(([x, y, a], i) => at(x, y, 1 + (i % 3) * 0.25, leaf, a))
          .join("") +
        at(64, 129, 1.12, fruit, 11) +
        at(121, 141, 1.31, fruit, -20) +
        at(159, 104, 1.03, fruit, 11) +
        at(211, 101, 0.9, fruit, -17) +
        at(119, 17, 0.97, blossom, 8) +
        at(89, 42, 1.1, blossom, -14) +
        at(29, 81, 0.82, blossom) +
        at(167, 44, 0.9, blossom, 30) +
        at(228, 42, 0.88, blossom) +
        at(45, 175, 0.58, blossom, 55) +
        at(175, 184, 0.41, blossom, 33)
      );
    },
    () => {
      const dark = "#15192d",
        gold = "#dfaa55";
      return (
        stars(gold) +
        c(120, 90, 79, "none", stroke(gold, 1)) +
        c(120, 90, 67, "#ead393") +
        c(141, 72, 57, "#222846") +
        many(3, (i) => diamond(120, 29 + i * 15, 3, gold)) +
        p("M-41 165l71-29 53 10 14-25h46l14 25 53-10 71 29v98H-41Z", dark) +
        many(5, (i) =>
          at(
            [36, 69, 120, 171, 204][i],
            156,
            [0.5, 0.72, 1.13, 0.72, 0.5][i],
            p(
              "M-24 0v-49h4Q-27-62-6-76l6-17 6 17Q27-62 20-49h4V0Z",
              dark,
              stroke(gold, 1.2),
            ) +
              line(
                "M-23-47h46m-44 4h42M0-89v-16M-17-39v36m34-36v36",
                gold,
                1.4,
              ) +
              p("M-9-2v-22l9-9 9 9v22Z", "#f3c773"),
          ),
        ) +
        line("M-43 156H284M-5 162h249m-258 6h270", gold, 1.6) +
        p("M120 142l28 17-28 40-28-40Z", "#339c91", stroke(gold, 2)) +
        p("M92 159h56l-28 40Z", "#1a5c62") +
        p("M120 142l10 17-10 40-11-40Z", "#92d1a8") +
        line("M92 159h56", gold, 1.1)
      );
    },
    () => {
      const dark = "#162e32",
        red = "#9b3826";
      const wheel = (x, y, r) =>
        c(x, y, r, dark, stroke("#e6b354", 2)) +
        c(x, y, r * 0.64, red) +
        many(4, (i) =>
          g(
            "rotate(" + i * 45 + " " + x + " " + y + ")",
            line("M" + x + " " + (y - r) + "v" + 2 * r, dark, 2.4),
          ),
        ) +
        c(x, y, 4, ivory);
      return (
        c(132, 90, 76, "#f6d693") +
        p(
          "M-50 138L-3 94l20 5 8-16 30-7 13-14 31 41 49-18 14 2 17 19 65-47 49 57v146H-50Z",
          "#b75a35",
        ) +
        p("M-40 135L25 87l30 36 74 6 56-11 79-39 40 152H-40Z", "#456e64") +
        p(
          "M-40 42V11C-22 3-18 2-5 6c8-16 33-13 44-2C62-3 80 1 87 17q34-12 54 12 21-2 28 17 23 4 12 34l-13 5q3-23-25-17Q130 57 112 62q-16-18-40-8-13-18-36-8Q15 56-9 41Z",
          "#fff0cd",
        ) +
        p(
          "M-35 24Q10 7 36 29q29-11 48 11 18-7 35 8-19-10-37-3-10-13-38-8-44-11-79 2Z",
          "#dfad64",
        ) +
        g(
          "rotate(5 120 140)",
          p(
            "M-50 86h111v58H-50Zm117-14h53v66H67Zm44 27h89l20 17v25H111Zm53-24h23l-4 32h-13Z",
            dark,
          ) +
            p("M-45 94h101v29H-45Zm119-14h34v22H74Z", red) +
            many(6, (i) => p("M" + (i * 16 - 37) + " 98h10v16h-10Z", ivory)) +
            p("M79 84h20v14H79Zm31 39h100v6H110Z", sun) +
            p("M-43 137h266v13H-43Zm250 6l25 24h-19Z", dark) +
            line("M62 69h60m38 7h31M-32 132h236", dark, 5) +
            c(206, 115, 8, ivory) +
            wheel(5, 147, 9) +
            wheel(42, 147, 9) +
            wheel(90, 145, 18) +
            wheel(134, 145, 18) +
            wheel(181, 148, 13) +
            line("M85 150h58l40-9", ivory, 3) +
            line("M-51 165H287m-337 6h337", dark, 3),
        ) +
        p("M-50 161l333 28v72H-50Z", dark) +
        line("M-40 168l265 25M2 181l120 12", "#b46032", 2)
      );
    },
    () => {
      const black = "#132f2c",
        gold = "#e8b660";
      const scroll =
        line(
          "M40 208Q8 179 26 129Q38 91 23 40Q16 15 40 16Q54 18 52 32T36 37Q30 27 42 28M25 161Q8 141 23 79M23 80Q2 55 17 18",
          gold,
          1.4,
        ) +
        many(5, (i) =>
          at(
            27,
            76 + i * 21,
            0.68,
            p("M0 0Q-22-3-15-28Q-2-20 0 0Z", gold),
            i % 2 ? 10 : -9,
          ),
        );
      return (
        scroll +
        g("translate(240 0) scale(-1 1)", scroll) +
        oval(120, 100, 77, 100, gold) +
        oval(120, 100, 74, 97, black) +
        oval(120, 100, 70, 92, "#d7a752") +
        oval(120, 100, 65, 87, "#ecd5a0") +
        p(
          "M52 153Q58 136 99 117l-3-27Q73 68 87 49 95 19 131 35 157 34 152 67l-5 7 8 15-8 2-1 6-2 4-1 9-17 1 7 15 20 5 27 23Q121 225 52 153Z",
          black,
        ) +
        p("M126 119l18 31-9-6 4 27-26-47Z", ivory) +
        p("M99 109l33 30-12 1 13 32-35-21-12-34Z", "#325449") +
        p(
          "M74 72Q65 55 84 50Q79 33 96 33Q95 21 121 24Q149 22 164 46Q152 36 154 58Q148 44 130 64Q121 52 113 78Q97 62 100 99Q78 98 74 72Z",
          black,
        ) +
        line(
          "M84 71Q77 54 100 52T119 36M98 35q21-12 36 2m-46 48q-7-17 5-19m34 9 12-3m-30 48-14 5 14 24-9 2 22 21",
          gold,
          1.6,
        ) +
        at(
          109,
          154,
          1,
          p("M0 0l12 6 9-13Q3-16 0 0M-8 1Q-15 4-14 12L4 8Z", "#477454") +
            c(0, 0, 10, cherry) +
            p("M-8-3q13-7 12 6Q2-4-8-3M-6 0l7 7-8-2Z", "#f0724a"),
        ) +
        diamond(120, 4, 6, gold) +
        diamond(120, 195, 6, gold)
      );
    },
    () => {
      const dark = "#1d3840",
        red = "#ac3929";
      return (
        many(5, (i) =>
          g(
            "translate(" + (i * 67 - 29) + " " + (i % 2 ? 12 : 16) + ")",
            p("M0 0l28 46-28 46-28-46Zm0 92 28 46-28 46-28-46Z", "#a4c5ba"),
          ),
        ) +
        c(119, 107, 85, "#efc074") +
        c(119, 107, 78, "#f3d79d") +
        p(
          "M144 87Q153 6 180 0Q203 2 170 77 216 9 239 19 254 39 178 90Q205 135 164 139L159 154 94 159l28-42Q87 115 96 102L114 84Z",
          ivory,
          stroke(dark, 2.7),
        ) +
        p(
          "M153 77Q158 37 182 12Q183 44 153 77M179 78Q211 27 232 30Q213 53 179 78",
          "#d78560",
        ) +
        c(134, 91, 6, dark) +
        c(132, 89, 2, ivory) +
        c(97, 103, 3, dark) +
        line(
          "M106 100L74 87m32 16-37-7m37 10-29 3M122 79q12-6 19 2m-37 30q18 4 27-3",
          dark,
          1.7,
        ) +
        p("M73 229Q76 155 124 128l52 6q52 23 62 93Z", red, stroke(dark, 3)) +
        p("M121 124l10 9 38-6-38 78Z", ivory, stroke(dark, 2)) +
        p("M134 143l-20-9 2 24 17-9 16 7 2-22Z", dark) +
        c(62, 121, 8, "none", stroke(dark, 3)) +
        c(62, 161, 37, "#d3963d", stroke(dark, 3)) +
        c(62, 161, 30, ivory, stroke(dark, 1.8)) +
        many(12, (i) =>
          g("rotate(" + i * 30 + " 62 161)", line("M62 134v5", dark, 2)),
        ) +
        line("M47 151l15 10 9-19", dark, 3) +
        c(62, 161, 3, cherry) +
        p(
          "M165 188Q142 186 108 196q-5-17-17-14Q62 175 72 194l17 14 49 5Z",
          ivory,
          stroke(dark, 2.5),
        ) +
        p("M228 220Q219 172 167 176L139 206l21 21Z", red, stroke(dark, 3))
      );
    },
  ];
  const grain = many(
    101,
    (i) =>
      "M" +
      ((i * 223 + i ** 3) % 83) +
      " " +
      ((i * 67 + i * i + i ** 3) % 79) +
      "l" +
      ((i % 3) + 1) +
      " .3",
  );
  const ctx =
    typeof document !== "undefined"
      ? document.createElement("canvas").getContext("2d")
      : null;
  const measured = (s, font, tracking = 0) => {
    if (!ctx) return s.length * 13;
    ctx.font = font;
    return ctx.measureText(s).width + s.length * tracking;
  };
  return function coverArt(index, title, author, square = false) {
    const n = ((Number(index) % 12) + 12) % 12,
      uid = "print-" + ++serial;
    const [bg, headline, subtitle] = themes[n];
    const height = square ? 240 : 360,
      italic = [2, 4, 7, 11].includes(n),
      modern = [3, 6, 9].includes(n);
    const sf = "Arial, Helvetica, sans-serif",
      serif = "Georgia, Times New Roman, serif";
    const f = modern ? sf : serif;
    const text = italic ? title : title.toUpperCase();
    const tracking = modern ? 0 : 0.2;
    const font = (italic ? "italic " : "") + "bold 27px " + f;
    const width = (str) => measured(str, font, tracking);
    const words = text.split(" ");
    let lines = [text];
    if (words.length > 1 && width(text) > 219) {
      let best = Infinity;
      for (let i = 1; i < words.length; i++) {
        let test = [words.slice(0, i).join(" "), words.slice(i).join(" ")];
        let len = Math.max(...test.map(width));
        if (len < best) {
          best = len;
          lines = test;
        }
      }
    }
    const maxWidth = Math.max(...lines.map(width));
    const size = Math.min(
      square ? (lines.length === 2 ? 24 : 33) : lines.length === 2 ? 32 : 39,
      (27 * 212) / maxWidth,
    );
    const base = square ? 18 : 31;
    const auth = author.toUpperCase();
    const authorSize = Math.min(
      square ? 10.8 : 12,
      (199 * 12) / measured(auth, "bold 12px " + sf, 1.7),
    );
    const baseLine =
      base +
      (square ? (lines.length === 1 ? 32 : 25) : lines.length === 1 ? 51 : 44);
    const s = square ? 0.795 : 1.14;
    const label =
      '<g text-anchor="middle"><text x="120" y="' +
      base +
      '" font-size="' +
      authorSize +
      '" font-weight="bold" fill="' +
      subtitle +
      '" font-family="' +
      sf +
      '" letter-spacing="1.55">' +
      escape(auth) +
      "</text>" +
      lines
        .map(
          (txt, i) =>
            '<text x="120" y="' +
            (baseLine + size * 0.97 * i) +
            '" font-size="' +
            size +
            '" font-style="' +
            (italic ? "italic" : "normal") +
            '" font-weight="bold" letter-spacing="' +
            tracking +
            '" fill="' +
            headline +
            '" font-family="' +
            f +
            '">' +
            escape(txt) +
            "</text>",
        )
        .join("") +
      "</g>";
    const ornament = square
      ? ""
      : line("M49 42h60m22 0h60", subtitle, 0.8) +
        diamond(120, 42, 3.5, subtitle);
    const frame = [2, 7, 8, 10].includes(n)
      ? p(
          "M5 5H235V" + (height - 5) + "H5Z",
          "none",
          stroke(subtitle, 1) + ' opacity=".7"',
        )
      : "";
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
      (square ? "240 240" : "200 300") +
      '" role="img" aria-label="' +
      escape(author + " — " + title) +
      '" style="display:block;width:100%;height:100%;overflow:hidden"><g transform="scale(' +
      (square ? 1 : 5 / 6) +
      ')">' +
      '<defs><pattern id="' +
      uid +
      '" width="83" height="79" patternUnits="userSpaceOnUse">' +
      line(grain, "#160e06", 0.77, 'opacity=".21"') +
      g("translate(-1 22)", line(grain, "#fff8df", 0.9, 'opacity=".23"')) +
      "</pattern></defs>" +
      '<rect width="240" height="' +
      height +
      '" fill="' +
      bg +
      '"/>' +
      at(120 - 120 * s, height - 210 * s, s, plate[n]()) +
      ornament +
      label +
      frame +
      '<rect width="240" height="' +
      height +
      '" fill="url(#' +
      uid +
      ')" pointer-events="none"/>' +
      "</g></svg>"
    );
  };
})();

// Original turntable illustration. Build a separate paint server for each instance.
export function deckArt(color = "#c05732", letter = "Д") {
  const uid = "dlp" + (deckArt.counter = (deckArt.counter || 0) + 1);
  const accent = /^#[0-9a-f]{3,8}$/i.test(color) ? color : "#c05732";
  const initial = (String(letter).match(/[А-ЯЁA-Z0-9]/iu) || [
    "Д",
  ])[0].toUpperCase();
  const seq = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("");
  let seed = 483;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const fill = (s) => "url(#" + uid + s + ")";
  const gradient = (id, colors, dir = "x") => {
    const axis = {
      x: "",
      y: 'x2="0" y2="1"',
      diag: 'x1="0" y1="0" x2="1" y2="1"',
      slant: 'x1=".2" y1="0" x2=".8" y2="1"',
    }[dir];
    return (
      '<linearGradient id="' +
      uid +
      id +
      '" ' +
      axis +
      ">" +
      colors
        .map((color, i) => {
          const [c, k] = color.split("/");
          return (
            '<stop offset="' +
            (k || (i / (colors.length - 1)).toFixed(3)) +
            '" stop-color="' +
            c +
            '"/>'
          );
        })
        .join("") +
      "</linearGradient>"
    );
  };
  const ellipse = (x, y, w, h, paint, attrs = "") =>
    '<ellipse cx="' +
    x +
    '" cy="' +
    y +
    '" rx="' +
    w +
    '" ry="' +
    h +
    '" fill="' +
    paint +
    '" ' +
    attrs +
    "/>";
  const ring = (r, stroke, width = 1, opacity = 1, attr = "") =>
    '<circle r="' +
    r +
    '" fill="none" stroke="' +
    stroke +
    '" stroke-width="' +
    width +
    '" opacity="' +
    opacity +
    '" ' +
    attr +
    "/>";
  const line = (d, paint, w = 1, attrs = "") =>
    '<path d="' +
    d +
    '" fill="none" stroke="' +
    paint +
    '" stroke-width="' +
    w +
    '" ' +
    attrs +
    "/>";
  const steel = [
    "#272422",
    "#858078/.1",
    "#e5d8bd/.2",
    "#534b40/.32",
    "#2b2926/.37",
    "#a4967e/.52",
    "#fcf3da/.65",
    "#9e9685/.76",
    "#3f3a30/.9",
    "#1b1916",
  ];
  const bronze = [
    "#5a4024",
    "#c69251",
    "#ffdf99",
    "#946134",
    "#513718",
    "#b98c51",
    "#ebbd75",
    "#704528",
  ];
  const lathe = [
    "#0d0c0a",
    "#38342e",
    "#191919",
    "#403e39",
    "#171717",
    "#36342e",
    "#161514",
  ];
  const platter = (x, y, r, h, paint, thickness) =>
    '<path d="M' +
    (x - r) +
    " " +
    y +
    "a" +
    r +
    " " +
    h +
    " 0 1 1 " +
    r * 2 +
    " 0v" +
    thickness +
    "a" +
    r +
    " " +
    h +
    " 0 1 1 -" +
    r * 2 +
    ' 0Z" fill="' +
    paint +
    '"/>';
  function knob(x, y, r, angle, mark) {
    const h = r * 0.56;
    return (
      '<g transform="translate(' +
      x +
      " " +
      y +
      ')">' +
      ellipse(
        3,
        6,
        r + 3,
        h + 2,
        "#050402",
        'opacity=".85" filter="' + fill("soft") + '"',
      ) +
      ellipse(
        0,
        2,
        r + 2,
        h + 2,
        "#080808",
        'stroke="#8c795c" stroke-width=".8"',
      ) +
      platter(0, -8, r, h, fill("steel"), 9) +
      seq(23, (i) => {
        const a = (i * Math.PI) / 22;
        return line(
          "M" +
            (Math.cos(a) * r).toFixed(2) +
            " " +
            (Math.sin(a) * h - 7).toFixed(2) +
            "v7",
          "#1b1916",
          0.63,
          'opacity=".52"',
        );
      }) +
      ellipse(0, -8, r, h, fill("cap"), 'stroke="#dbceb5" stroke-width=".9"') +
      line(
        "M0 -8l" +
          (r * 0.95 * Math.cos(angle)).toFixed(1) +
          " " +
          (h * 0.95 * Math.sin(angle)).toFixed(1),
        "#28211d",
        1.8,
      ) +
      '<text y="' +
      (h + 11) +
      '" text-anchor="middle" fill="#d5c6ad" font-size="5" letter-spacing="1">' +
      mark +
      "</text></g>"
    );
  }
  const screw = (x, y) =>
    '<g transform="translate(' +
    x +
    " " +
    y +
    ')">' +
    ellipse(0, 0.5, 3.5, 2.1, "#15120e", 'stroke="#807052" stroke-width=".5"') +
    ellipse(0, 0, 2.5, 1.4, fill("cap")) +
    line("M-1.5 1 1.5 -1", "#403228", 0.8) +
    "</g>";
  const grain = seq(163, (i) => {
    const x = -160 + random() * 758,
      y = 228 + random() * 64;
    const w = 35 + random() * 420,
      drift = random() * 6 - 3;
    return line(
      "M" +
        x.toFixed(1) +
        " " +
        y.toFixed(1) +
        "q" +
        (w * 0.2).toFixed(1) +
        " " +
        drift.toFixed(2) +
        " " +
        (w * 0.5).toFixed(1) +
        " 0t" +
        (w * 0.5).toFixed(1) +
        " 0",
      i % 3 ? "#240b03" : "#feb561",
      (random() * 0.85 + 0.2).toFixed(2),
      'opacity="' + (0.045 + random() * 0.25).toFixed(2) + '"',
    );
  });
  const shine = seq(155, (i) => {
    // Narrow angular reflections of the room lights in the record lacquer.
    const a = (i / 155) * Math.PI * 2;
    const ray = (peak, delta) => Math.exp(-Math.pow((a - peak) / delta, 2));
    const luminous =
      ray(3.77, 0.27) * 0.21 +
      ray(3.93, 0.051) * 0.14 +
      ray(0.64, 0.33) * 0.17 +
      ray(0.46, 0.085) * 0.08 +
      ray(5.04, 0.1) * 0.045 +
      ray(2.55, 0.24) * 0.066 +
      ray(1.91, 0.082) * 0.075;
    if (luminous < 0.002) return "";
    const p = (t) =>
      (Math.cos(t) * 193).toFixed(2) + " " + (Math.sin(t) * 193).toFixed(2);
    return (
      '<path fill="' +
      (a > Math.PI ? "#fff1d2" : "#c6d2df") +
      '" opacity="' +
      luminous.toFixed(3) +
      '" d="M0 0L' +
      p(a - 0.022) +
      " " +
      p(a + 0.022) +
      'Z"/>'
    );
  });
  const grooves = seq(109, (i) => {
    const r = 62 + i * 1.16;
    const band = [79, 101, 124, 150, 171].some((b) => Math.abs(b - r) < 0.83);
    return ring(
      r.toFixed(1),
      band ? "#030305" : i % 4 === 0 ? "#e8dac8" : "#9796a0",
      band ? 0.91 : 0.44,
      band ? 0.81 : (0.1 + random() * 0.18).toFixed(2),
    );
  });
  const arm = "M500 53 C488 79 483 105 452 122 S402 132 381 153 L367 167";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 311" width="100%" style="display:block;overflow:visible" aria-hidden="true" font-family="Arial,sans-serif">
    <defs>
      ${gradient("steel", steel)}${gradient("bronze", bronze)}${gradient("black", lathe)}
      ${gradient("cap", ["#48433b", "#9f9688", "#f9efd7", "#c9c1b2", "#8a847b", "#70695e"], "slant")}
      ${gradient("rail", ["#3c210e", "#b9763b", "#663416", "#40200f", "#92542a", "#351d10"], "diag")}
      ${gradient("walnut", ["#49200d", "#8b4720/.08", "#622c13/.21", "#91451c/.45", "#632b12/.67", "#86421d/.85", "#3d1d0e"])}
      ${gradient("woodLight", ["#170b04", "#260f0355/.12", "#ffbe7008/.38", "#78390e22/.71", "#241009/.99"], "y")}
      ${gradient("deck", ["#312e2b", "#564f44/.24", "#33312d/.48", "#302e2b/.77", "#171715"], "diag")}
      ${gradient("rim", ["#191813", "#dad2b8", "#6e6252", "#fcf2d4", "#403e38", "#b5ac97", "#554f45", "#151513"])}
      ${gradient("disc", ["#1f1c1b", "#080809/.35", "#1c1a1a/.47", "#0c0b0d/.66", "#171617"], "diag")}
      ${gradient("vinyl", ["#7a7060", "#3e3936", "#0b0b0c", "#57534f", "#292728", "#111112", "#48443d"], "diag")}
      ${gradient("paper", ["#faf0cb", "#f6dfad", "#cab78a"], "diag")}
      ${gradient("front", ["#ca9955", "#81542d", "#e1ad64", "#8a5d35", "#51341b", "#bc8542"])}
      ${gradient("arm", ["#4a4845", "#f5ead6/.08", "#e0dddd/.25", "#aaa296/.4", "#5b5347/.56", "#efebdf/.67", "#e5dbc8/.86", "#b8afa2"], "diag")}
      <filter id="${uid}soft" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="3"/></filter>
      <filter id="${uid}floor" x="-20%" y="-100%" width="140%" height="300%"><feGaussianBlur stdDeviation="6"/></filter>
      <filter id="${uid}grain"><feTurbulence type="fractalNoise" baseFrequency=".035 .68" numOctaves="3" seed="7" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter>
      <clipPath id="${uid}frontclip"><rect x="6" y="231" width="588" height="53" rx="7"/></clipPath>
      <clipPath id="${uid}metalclip"><path d="M64 21H536L573 221H27Z"/></clipPath>
      <style>@keyframes ${uid}turn{to{transform:rotate(360deg)}} .playing .${uid}label{animation:${uid}turn 5s linear infinite}@media(prefers-reduced-motion:reduce){.playing .${uid}label{animation:none}}</style>
    </defs>
    <ellipse cx="300" cy="293" rx="283" ry="11" fill="#0e0602" opacity=".85" filter="${fill("floor")}"/>
    ${[68, 532].map((x) => platter(x, 282, 34, 5, fill("black"), 15) + platter(x, 284, 35, 4, fill("steel"), 3) + ellipse(x, 294, 33, 5, "#080706", 'opacity=".6"')).join("")}
    <rect x="13" y="243" width="574" height="46" rx="9" fill="#1b1009"/>
    <rect x="6" y="230" width="588" height="54" rx="7" fill="${fill("walnut")}" stroke="#1b0b04" stroke-width="1.5"/>
    <g clip-path="${fill("frontclip")}">${grain}
      <rect x="0" y="230" width="600" height="56" filter="${fill("grain")}" opacity=".21" style="mix-blend-mode:soft-light"/>
      <rect x="5" y="230" width="590" height="56" fill="${fill("woodLight")}"/>
    </g>
    <path d="M9 278H591" stroke="#c6793b" opacity=".36"/>
    <path d="M6 235H594" stroke="${fill("bronze")}" stroke-width="3"/>
    <path d="M7 237H593" stroke="#1c100b" stroke-width="1.5"/>
    <path d="M11 233Q4 233 7 224L46 18Q47 10 56 10H544Q553 10 554 18L593 224Q596 233 589 233Z" fill="${fill("rail")}" stroke="#180d07" stroke-width="1.5"/>
    <path d="M9 231 49 16 Q50 13 57 13 H544 Q550 13 551 17L591 231Z" fill="none" stroke="#f3b16b" stroke-width="1.2" opacity=".53"/>
    <path d="M23 223 61 19H539L577 223Z" fill="#0c0b0a" stroke="${fill("bronze")}" stroke-width="1.2"/>
    <path d="M27 220 64 23H536L573 220Z" fill="${fill("deck")}"/>
    <g clip-path="${fill("metalclip")}">
      <rect x="20" y="22" width="560" height="200" filter="${fill("grain")}" opacity=".13" style="mix-blend-mode:luminosity"/>
      ${seq(95, (i) => line("M20 " + (24 + i * 2.1).toFixed(1) + "h560", "#f9eecf", 0.43, 'opacity=".05"'))}
      ${ellipse(250, 130, 200, 102, "#000", 'opacity=".87" filter="' + fill("soft") + '"')}
    </g>
    ${screw(71, 31)}${screw(39, 213)}${screw(562, 213)}${screw(529, 31)}
    <g transform="translate(15 8) scale(.95 .925)">
      ${platter(244, 120, 204, 106, fill("black"), 6)}
      ${platter(244, 115, 204, 106, fill("rim"), 8)}
      ${seq(122, (i) => {
        const a = ((i + 0.5) * Math.PI) / 122;
        return line(
          "M" +
            (244 + 204 * Math.cos(a)).toFixed(2) +
            " " +
            (116 + 106 * Math.sin(a)).toFixed(2) +
            "v5.8",
          "#131313",
          (0.5 + 1.5 * Math.sin(a)).toFixed(2),
          'opacity=".82"',
        );
      })}
      ${ellipse(244, 115, 204, 106, "#292621", 'stroke="' + fill("cap") + '" stroke-width="2"')}
      ${ellipse(244, 114, 201, 104, "#131313", 'stroke="#050505" stroke-width="2"')}
      <g transform="translate(244 111) scale(1 .526)">
        <circle r="195" fill="${fill("disc")}" stroke="${fill("vinyl")}" stroke-width="3"/>
        ${shine}${grooves}
        ${ring(192, "#56504c", 0.85)}${ring(189, "#060606", 2.2)}${ring(186.3, "#95887f", 0.7, 0.5)}${ring(62, "#66605e", 0.7, 0.7)}${ring(59, "#151515", 2)}
        <g id="deck-label" class="${uid}label">
          <circle r="55" fill="${fill("paper")}" stroke="#211d18" stroke-width="1.5"/>
          <circle r="51" fill="${accent}"/>
          <path d="M-49 13A51 51 0 0 0 49 13Z" fill="${fill("paper")}"/>
          ${ring(48.2, "#ffefcc", 0.85, 0.8)}
          <g text-anchor="middle" fill="#fff2cf">
            <text y="-18" font-size="23" font-family="Georgia,serif" font-weight="bold">${initial}</text>
            <path d="M-34 -22h17m-13 4h10m37-4h17m-14 4h10" stroke="currentColor" color="#fff2cf" stroke-width="1.4"/>
            <text x="-29" y="4" font-size="7" letter-spacing="1">33⅓</text>
            <text x="31" y="4" font-size="8">A</text>
            <text y="28" fill="#412515" font-family="Georgia,serif" font-size="12" font-weight="bold" letter-spacing="1">dowlit</text>
            <path d="M-17 34H17M-12 37H12" stroke="#633d23" stroke-width=".85"/>
          </g>
        </g>
      </g>
      ${ellipse(246, 112, 8, 3, "#1c0e08", 'opacity=".7"')}${platter(244, 103, 4.5, 2.8, fill("bronze"), 8)}${ellipse(244, 103, 4.5, 2.8, "#ffe9af")}
    </g>
    <g>
      ${ellipse(501, 61, 43, 24, "#0c0906", 'filter="' + fill("soft") + '"')}
      ${platter(498, 52, 39, 20, fill("black"), 9)}${ellipse(498, 52, 39, 20, fill("cap"), 'stroke="#bdb194" stroke-width="1.5"')}
      ${ellipse(498, 52, 34, 17, "#1a1917")}${platter(498, 41, 25, 14, fill("steel"), 12)}
      ${ellipse(498, 41, 25, 14, "#262522", 'stroke="#dfd5bf" stroke-width="1"')}
      <path d="M493 51 517 13" stroke="#1b1916" stroke-width="13"/>
      <g transform="translate(517 20) rotate(29)">
        <rect x="-15" y="-12" width="30" height="23" rx="5" fill="${fill("steel")}" stroke="#17140e" stroke-width="1.6"/>
        <path d="M-15 5H15M-15 8H15M-15 1H15" stroke="#302b25" stroke-width="1.3"/>
      </g>
      ${ellipse(498, 43, 17, 11, fill("black"), 'stroke="#827a66" stroke-width="2"')}
      ${ellipse(498, 40, 12, 7, fill("cap"))}${screw(498, 40)}
      ${platter(510, 98, 12, 7, fill("black"), 8)}${ellipse(510, 98, 12, 7, fill("cap"))}
      ${line("M510 96l13 -17", "#151311", 5)}${line("M509 96l13 -17", "#c7bfb1", 2)}
      <rect x="510" y="115" width="17" height="44" rx="3" fill="#1b1917" stroke="#776955"/>
      <path d="M519 121v33" stroke="#070707" stroke-width="4"/>
      ${seq(10, (i) => line("M" + (i % 3 === 0 ? "501" : "504") + " " + (120 + i * 3.7) + "H509", "#b0a58e", 0.65))}
      <rect x="508" y="135" width="21" height="7" rx="1" fill="${fill("cap")}" stroke="#0c0a09"/>
      ${line(arm, "#060503", 14, 'transform="translate(4 10)" opacity=".9" filter="' + fill("soft") + '"')}
      ${line(arm, "#1f1b16", 13)}${line(arm, fill("arm"), 10.5)}${line(arm, "#f9f1da", 2.3, 'transform="translate(-2 -2)"')}${line(arm, "#6b655d", 1.6, 'transform="translate(2.6 2.6)"')}
      <g transform="translate(371 163) rotate(48)">
        <rect x="-8" y="-17" width="16" height="15" rx="2" fill="${fill("steel")}" stroke="#3b352c"/>
        <rect x="-10" y="-4" width="22" height="24" rx="3" fill="#090807" stroke="#574b3b"/>
        <rect x="-7" y="12" width="16" height="10" rx="2" fill="#bc6834"/>
        <rect x="-10" y="-6" width="20" height="20" rx="2" fill="${fill("black")}" stroke="#897f70"/>
        <path d="M8 3H28L32 -1" fill="none" stroke="#0f0d0d" stroke-width="4" stroke-linecap="round"/>
        <path d="M8 2H28L32 -2" fill="none" stroke="#cac1ab" stroke-width="1.4"/>
        ${screw(-4, 1)}${screw(5, 1)}
      </g>
    </g>
    ${knob(472, 193, 19, 4.4, "SPEED")}${knob(528, 193, 19, 5.4, "LEVEL")}
    ${ellipse(73, 194, 21, 13, "#100f0c", 'stroke="#8b7655" stroke-width="1.3"')}
    ${platter(73, 189, 17, 9, fill("steel"), 5)}${ellipse(73, 189, 17, 9, fill("cap"), 'stroke="#ccc2af"')}
    ${line("M65 189H81", "#9b8e7b", 1)}
    ${ellipse(102, 201, 5, 3.5, "#ff4200", 'filter="' + fill("soft") + '"')}${ellipse(102, 201, 3.2, 1.9, "#ff9c53")}
    <g transform="translate(300 258)">
      <rect x="-56" y="-12" width="112" height="25" rx="3" fill="#1b0d05" opacity=".8"/>
      <rect x="-56" y="-13" width="112" height="24" rx="2" fill="${fill("front")}" stroke="#27170a"/>
      <rect x="-53" y="-10" width="106" height="18" rx="1" fill="#271c14" stroke="#ffe5a0" stroke-width=".5"/>
      <text y="4" text-anchor="middle" font-family="Georgia,serif" font-weight="bold" fill="#f7ce8b" font-size="16" letter-spacing="2">dowlit</text>
      ${screw(-46, -1)}${screw(46, -1)}
    </g>
  </svg>`;
}
