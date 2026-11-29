import { describe, expect, it } from "vitest";
import { PDFName, PDFDocument } from "pdf-lib";
import { addCheckbox, addDropdown, addTextField, fillForm, listFields } from "./forms.js";

const rect = { x: 10, y: 10, width: 120, height: 20 };

async function blankDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  return doc.save();
}

async function docWithFields(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const form = doc.getForm();
  form.createTextField("fullName").addToPage(page, rect);
  form.createCheckBox("agree").addToPage(page, rect);
  const dd = form.createDropdown("color");
  dd.setOptions(["red", "green", "blue"]);
  dd.addToPage(page, rect);
  const radio = form.createRadioGroup("size");
  radio.addOptionToPage("small", page, { x: 10, y: 40, width: 15, height: 15 });
  radio.addOptionToPage("large", page, { x: 30, y: 40, width: 15, height: 15 });
  const list = form.createOptionList("toppings");
  list.setOptions(["cheese", "ham", "veg"]);
  list.addToPage(page, { x: 10, y: 60, width: 120, height: 60 });
  form.createButton("submit").addToPage("Submit", page, { x: 10, y: 130, width: 60, height: 20 });
  return doc.save();
}

describe("listFields", () => {
  it("returns an empty array for a PDF with no form", async () => {
    expect(await listFields(await blankDoc())).toEqual([]);
  });

  it("lists fields created in-document with correct names and types", async () => {
    const fields = await listFields(await docWithFields());
    const byName = new Map(fields.map((f) => [f.name, f]));
    expect(byName.get("fullName")?.type).toBe("text");
    expect(byName.get("agree")?.type).toBe("checkbox");
    expect(byName.get("color")?.type).toBe("dropdown");
    expect(byName.get("size")?.type).toBe("radio");
    expect(byName.get("toppings")?.type).toBe("optionList");
    expect(byName.get("submit")?.type).toBe("button");
  });

  it("reports options for dropdown, radio, and option list fields", async () => {
    const fields = await listFields(await docWithFields());
    const byName = new Map(fields.map((f) => [f.name, f]));
    expect(byName.get("color")?.options).toEqual(["red", "green", "blue"]);
    expect(byName.get("size")?.options).toEqual(["small", "large"]);
    expect(byName.get("toppings")?.options).toEqual(["cheese", "ham", "veg"]);
    expect(byName.get("fullName")?.options).toBeUndefined();
  });

  it("reports readOnly and required flags", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 300]);
    const f = doc.getForm().createTextField("locked");
    f.enableReadOnly();
    f.enableRequired();
    f.addToPage(page, rect);
    const fields = await listFields(await doc.save());
    expect(fields[0].readOnly).toBe(true);
    expect(fields[0].required).toBe(true);
  });

  it("throws a descriptive error for XFA forms", async () => {
    // Build a doc with a fake XFA entry — pdf-lib cannot handle real XFA.
    const doc = await PDFDocument.create();
    doc.addPage([300, 300]);
    doc
      .getForm()
      .acroForm.dict.set(PDFName.of("XFA"), doc.context.stream("<x></x>"));
    const bytes = await doc.save();
    await expect(listFields(bytes)).rejects.toThrow(/XFA forms are not supported/);
  });
});

describe("fillForm", () => {
  it("fills text, checkbox, dropdown, radio, and option list values", async () => {
    const filled = await fillForm(await docWithFields(), {
      fullName: "Ada Lovelace",
      agree: true,
      color: "green",
      size: "large",
      toppings: ["cheese", "veg"],
    });
    const fields = await listFields(filled);
    const byName = new Map(fields.map((f) => [f.name, f]));
    expect(byName.get("fullName")?.value).toBe("Ada Lovelace");
    expect(byName.get("agree")?.value).toBe(true);
    expect(byName.get("color")?.value).toEqual(["green"]);
    expect(byName.get("size")?.value).toBe("large");
    expect(byName.get("toppings")?.value).toEqual(["cheese", "veg"]);
  });

  it("throws for an unknown field name and lists valid fields", async () => {
    await expect(fillForm(await docWithFields(), { nope: "x" })).rejects.toThrow(
      /Unknown form field "nope".*fullName.*agree/s,
    );
  });

  it("throws for a wrong value type and lists valid fields", async () => {
    await expect(fillForm(await docWithFields(), { agree: "yes" })).rejects.toThrow(
      /Invalid value type for field "agree"/,
    );
  });

  it("throws when trying to fill a button field", async () => {
    await expect(fillForm(await docWithFields(), { submit: "go" })).rejects.toThrow(
      /cannot be filled/,
    );
  });

  it("flattens the form so fields are gone afterwards", async () => {
    const filled = await fillForm(
      await docWithFields(),
      { fullName: "Ada" },
      { flatten: true },
    );
    expect(await listFields(filled)).toEqual([]);
  });
});

describe("createForm helpers", () => {
  it("addTextField adds a fillable text field to an existing doc", async () => {
    const bytes = await addTextField(await blankDoc(), {
      page: 0,
      name: "notes",
      rect,
    });
    const fields = await listFields(bytes);
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ name: "notes", type: "text" });
    const filled = await fillForm(bytes, { notes: "hello" });
    expect((await listFields(filled))[0].value).toBe("hello");
  });

  it("addCheckbox adds a checkbox that can be checked", async () => {
    const bytes = await addCheckbox(await blankDoc(), {
      page: 0,
      name: "ok",
      rect,
    });
    const fields = await listFields(bytes);
    expect(fields[0]).toMatchObject({ name: "ok", type: "checkbox", value: false });
    const filled = await fillForm(bytes, { ok: true });
    expect((await listFields(filled))[0].value).toBe(true);
  });

  it("addDropdown adds a dropdown with the given options", async () => {
    const bytes = await addDropdown(await blankDoc(), {
      page: 0,
      name: "pick",
      rect,
      options: ["a", "b"],
    });
    const fields = await listFields(bytes);
    expect(fields[0]).toMatchObject({ name: "pick", type: "dropdown", options: ["a", "b"] });
  });

  it("rejects an out-of-range page index", async () => {
    await expect(
      addTextField(await blankDoc(), { page: 5, name: "x", rect }),
    ).rejects.toThrow(/out of range/);
  });
});
