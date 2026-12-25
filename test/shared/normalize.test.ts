import { describe, expect, it } from "vitest";
import {
  MAX_NAME_LENGTH,
  MAX_NOTE_LENGTH,
  matchKey,
  NORMALIZE_VERSION,
  validateLengths,
} from "../../shared/normalize.ts";

describe("matchKey", () => {
  it("gives Avocado, avocados and 'AVOCADOS ' the same key", () => {
    expect(matchKey("Avocado")).toBe(matchKey("avocados"));
    expect(matchKey("AVOCADOS ")).toBe(matchKey("avocados"));
    expect(matchKey("Avocado")).toBe("avocado");
  });

  it("does not singularise Hummus, Asparagus or Swiss", () => {
    expect(matchKey("Hummus")).toBe("hummus");
    expect(matchKey("Asparagus")).toBe("asparagus");
    expect(matchKey("Swiss")).toBe("swiss");
  });

  it("treats a word ending in 'is' like any other plural, so kiwi meets kiwis", () => {
    expect(matchKey("kiwis")).toBe(matchKey("kiwi"));
    // A real singular loses its "s" too; the key is never shown and its spellings still agree.
    expect(matchKey("Basis")).toBe(matchKey("basi"));
    // Three letters or fewer are left alone.
    expect(matchKey("Tzatziki dis")).toBe("tzatziki dis");
  });

  it("shares a key between Berries and berry", () => {
    expect(matchKey("Berries")).toBe(matchKey("berry"));
  });

  it("shares a key between Tomatoes and tomato", () => {
    expect(matchKey("Tomatoes")).toBe(matchKey("tomato"));
  });

  it("shares a key between Glasses and glass", () => {
    expect(matchKey("Glasses")).toBe(matchKey("glass"));
  });

  it("removes 'es' after ch, sh and x", () => {
    expect(matchKey("peaches")).toBe(matchKey("peach"));
    expect(matchKey("dishes")).toBe(matchKey("dish"));
    expect(matchKey("boxes")).toBe(matchKey("box"));
  });

  it("drops a plain trailing s", () => {
    expect(matchKey("apples")).toBe("apple");
    expect(matchKey("cheeses")).toBe("cheese");
  });

  it("leaves very short words ending in s alone", () => {
    expect(matchKey("gas")).toBe("gas");
  });

  it("only singularises the last word", () => {
    expect(matchKey("potatoes chips")).toBe("potatoes chip");
  });

  it("shares a key between 'Prescriptions!!' and 'prescription'", () => {
    expect(matchKey("Prescriptions!!")).toBe(matchKey("prescription"));
  });

  it("drops all kinds of trailing punctuation", () => {
    expect(matchKey("milk.")).toBe("milk");
    expect(matchKey("milk?!")).toBe("milk");
    expect(matchKey("milk, ")).toBe("milk");
  });

  it("keeps trailing symbols that are part of the name", () => {
    expect(matchKey("2%")).toBe("2%");
  });

  it("gives curly and straight apostrophes the same key", () => {
    expect(matchKey("Mom\u2019s granola")).toBe(matchKey("Mom's granola"));
    expect(matchKey("Mom\u2018s granola")).toBe(matchKey("Mom's granola"));
  });

  it("gives curly and straight double quotes the same key", () => {
    expect(matchKey("\u201Cfresh\u201D bread")).toBe(matchKey('"fresh" bread'));
  });

  it("trims and collapses internal whitespace", () => {
    expect(matchKey("  ground   turkey \t")).toBe("ground turkey");
  });

  it("returns an empty key for empty or whitespace-only input", () => {
    expect(matchKey("")).toBe("");
    expect(matchKey("   ")).toBe("");
    expect(matchKey("!!")).toBe("");
  });

  it("is idempotent", () => {
    for (const text of ["Berries", "Glasses", "Prescriptions!!", "AVOCADOS "]) {
      expect(matchKey(matchKey(text))).toBe(matchKey(text));
    }
  });
});

describe("NORMALIZE_VERSION", () => {
  it("is a positive integer", () => {
    expect(Number.isInteger(NORMALIZE_VERSION)).toBe(true);
    expect(NORMALIZE_VERSION).toBeGreaterThan(0);
  });
});

describe("validateLengths", () => {
  it("caps are 120 and 500", () => {
    expect(MAX_NAME_LENGTH).toBe(120);
    expect(MAX_NOTE_LENGTH).toBe(500);
  });

  it("accepts a 120-character name and rejects a 121-character name", () => {
    expect(validateLengths("a".repeat(120)).ok).toBe(true);
    const result = validateLengths("a".repeat(121));
    expect(result).toEqual({ ok: false, field: "name", max: 120 });
  });

  it("accepts a 500-character note and rejects a 501-character note", () => {
    expect(validateLengths("milk", "n".repeat(500)).ok).toBe(true);
    expect(validateLengths("milk", "n".repeat(501))).toEqual({
      ok: false,
      field: "note",
      max: 500,
    });
  });

  it("accepts a missing note", () => {
    expect(validateLengths("milk")).toEqual({ ok: true });
  });

  it("rejects an empty name", () => {
    expect(validateLengths("   ")).toEqual({ ok: false, field: "name", max: 120 });
  });
});

describe("matchKey: singular and regular plural share a key", () => {
  const pairs: [string, string][] = [
    ["cookie", "cookies"],
    ["brownie", "brownies"],
    ["veggie", "veggies"],
    ["smoothie", "smoothies"],
    ["pie", "pies"],
    ["tie", "ties"],
    ["fry", "fries"],
    ["berry", "berries"],
    ["cherry", "cherries"],
    ["brie", "bries"],
    ["shoe", "shoes"],
    ["toe", "toes"],
    ["tomato", "tomatoes"],
    ["potato", "potatoes"],
    ["avocado", "avocados"],
    ["bay leaf", "bay leaves"],
    ["loaf", "loaves"],
    ["olive", "olives"],
    ["chive", "chives"],
    ["clove", "cloves"],
    ["peach", "peaches"],
    ["radish", "radishes"],
    ["box", "boxes"],
    ["glass", "glasses"],
    ["chip", "chips"],
    ["pea", "peas"],
    ["green onion", "green onions"],
    ["half", "halves"],
    ["knife", "knives"],
    ["aloe", "aloes"],
  ];
  for (const [one, many] of pairs) {
    it(`${one} / ${many}`, () => {
      expect(matchKey(one)).toBe(matchKey(many));
    });
  }
});

describe("matchKey: words that must not change", () => {
  for (const word of ["hummus", "asparagus", "swiss", "couscous", "citrus", "watercress", "gas"]) {
    it(word, () => {
      expect(matchKey(word)).toBe(word);
    });
  }

  it("molasses may become molass (not special-cased)", () => {
    expect(matchKey("molasses")).toBe("molass");
  });
});

describe("matchKey: the rules of version 2", () => {
  const meets: [string, string[]][] = [
    ["kiwi", ["kiwis"]],
    ["chili", ["chilis", "chilies", "chily"]],
    ["pierogi", ["pierogis", "pierogies", "pierogy"]],
    ["bok choi", ["bok choy", "Bok Choys"]],
    ["quiche", ["quiches"]],
    ["brioche", ["brioches"]],
    ["mousse", ["mousses"]],
    ["ski", ["skis"]],
    ["zucchini", ["zucchinis"]],
  ];
  for (const [one, others] of meets) {
    it(`${one} meets ${others.join(", ")}`, () => {
      for (const other of others) expect(matchKey(other), other).toBe(matchKey(one));
    });
  }

  it("a plural in 'is' loses its 's' like any other plural", () => {
    expect(matchKey("kiwis")).toBe("kiwy");
    expect(matchKey("tennis")).toBe("tenny");
  });

  it("a final 'i' becomes 'y' only in a word of more than three letters", () => {
    expect(matchKey("taxi")).toBe("taxy");
    expect(matchKey("ski")).toBe("ski");
  });

  it("a final 'e' after ch, sh, x or ss is dropped only in a word of more than three letters", () => {
    expect(matchKey("quiche")).toBe("quich");
    expect(matchKey("mousse")).toBe("mouss");
    expect(matchKey("axe")).toBe("axe");
    expect(matchKey("she")).toBe("she");
  });

  it("only the last word is changed", () => {
    expect(matchKey("bok choi")).toBe("bok choy");
    expect(matchKey("kiwis and quiche")).toBe("kiwis and quich");
  });

  it("leaves 'ss' and 'us' words, and the other 'e' endings, alone", () => {
    for (const word of ["glass", "swiss", "hummus", "asparagus", "couscous", "cheese", "olive"]) {
      expect(matchKey(word), word).toBe(word);
    }
  });
});

describe("matchKey: results that did not change from version 1", () => {
  const same: [string, string][] = [
    ["milk", "milk"],
    ["eggs", "egg"],
    ["tomatoes", "tomato"],
    ["potatoes", "potato"],
    ["berries", "berry"],
    ["cookies", "cooky"],
    ["pies", "pie"],
    ["toes", "toe"],
    ["shoes", "sho"],
    ["peaches", "peach"],
    ["dishes", "dish"],
    ["boxes", "box"],
    ["glasses", "glass"],
    ["olives", "olive"],
    ["leaves", "leaf"],
    ["loaves", "loaf"],
    ["peas", "pea"],
    ["oats", "oat"],
    ["green onions", "green onion"],
    ["Bay Leaves", "bay leaf"],
  ];
  for (const [name, key] of same) {
    it(`${name} is ${key}`, () => {
      expect(matchKey(name)).toBe(key);
    });
  }

  it("singular and plural of these pairs still share a key", () => {
    for (const [one, many] of [
      ["egg", "eggs"],
      ["tomato", "tomatoes"],
      ["potato", "potatoes"],
      ["berry", "berries"],
      ["cookie", "cookies"],
      ["pie", "pies"],
      ["toe", "toes"],
      ["shoe", "shoes"],
      ["peach", "peaches"],
      ["dish", "dishes"],
      ["box", "boxes"],
      ["glass", "glasses"],
      ["olive", "olives"],
      ["leaf", "leaves"],
      ["loaf", "loaves"],
      ["pea", "peas"],
      ["oat", "oats"],
    ] as const) {
      expect(matchKey(one), one).toBe(matchKey(many));
    }
  });
});

describe("matchKey: text that ends in punctuation after the last word", () => {
  it("keeps going until nothing changes, so a key is always its own key", () => {
    // One pass would give "dogs." and a second "dog".
    expect(matchKey("dogs.s")).toBe("dog");
    expect(matchKey("milk?, ")).toBe("milk");
  });
});

describe("matchKey: distinct things stay distinct", () => {
  it("pea vs pear", () => {
    expect(matchKey("pea")).not.toBe(matchKey("pear"));
  });
  it("olive vs olive oil", () => {
    expect(matchKey("olive")).not.toBe(matchKey("olive oil"));
  });
  it("chip vs chive", () => {
    expect(matchKey("chip")).not.toBe(matchKey("chive"));
  });
});

describe("matchKey: words that are also built-in property names", () => {
  it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"])(
    "%s is treated as an ordinary word",
    (word) => {
      const key = matchKey(word);
      expect(key).toBe(word.toLowerCase());
      expect(matchKey(key)).toBe(key);
    },
  );

  it("a key is its own key for every sample name", () => {
    for (const name of [
      "Cookies",
      "2 avocados",
      "Olive oil",
      "Shoes",
      "Peaches",
      "leaves",
      "Hummus",
    ]) {
      const key = matchKey(name);
      expect(matchKey(key)).toBe(key);
    }
  });
});
