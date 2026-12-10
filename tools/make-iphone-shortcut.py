# Build the Send to Reader share-sheet shortcut (iPhone + Mac).
# Sign the generated file with shortcuts sign --mode people-who-know-me.
# Keep both files private because they contain the Reader Inbox key.
import plistlib
import sys
import uuid
from pathlib import Path

if len(sys.argv) != 4:
    sys.exit("usage: make-iphone-shortcut.py <reader_key file> <out.shortcut> https://<your-inbox>.vercel.app")

key = Path(sys.argv[1]).read_text().strip()
save_url = sys.argv[3].rstrip("/") + "/api/save"
shortcut_input = {"Type": "ExtensionInput"}
arc_app = "com.evanche.arc-to-reader"


def uid():
    return str(uuid.uuid4()).upper()


def attachment(variable):
    return {"Value": variable, "WFSerializationType": "WFTextTokenAttachment"}


def token(value):
    # A text field needs a text token wrapper even when it contains only a variable.
    if isinstance(value, str):
        string, ranges = value, {}
    else:
        string, ranges = "\ufffc", {"{0, 1}": value}
    return {
        "Value": {"string": string, "attachmentsByRange": ranges},
        "WFSerializationType": "WFTextTokenString",
    }


def fields(values):
    items = [
        {"WFItemType": 0, "WFKey": token(name), "WFValue": token(value)}
        for name, value in values.items()
    ]
    return {"Value": {"WFDictionaryFieldValueItems": items}, "WFSerializationType": "WFDictionaryFieldValue"}


actions = []


def add(name, **params):
    actions.append({
        "WFWorkflowActionIdentifier": "is.workflow.actions." + name,
        "WFWorkflowActionParameters": params,
    })


def result(name, label, **params):
    action_id = uid()
    add(name, UUID=action_id, **params)
    return {"Type": "ActionOutput", "OutputUUID": action_id, "OutputName": label}


def start_if(variable, condition, **params):
    group = uid()
    add("conditional", GroupingIdentifier=group, WFControlFlowMode=0, WFCondition=condition,
        WFInput={"Type": "Variable", "Variable": attachment(variable)}, **params)
    return group


def save(**values):
    add("downloadurl", WFURL=save_url, WFHTTPMethod="POST", ShowHeaders=True,
        WFHTTPHeaders=fields({"Authorization": "Bearer " + key}),
        WFHTTPBodyType="JSON", WFJSONValues=fields(values))


missing_input = start_if(shortcut_input, 101)
add("openapp", WFAppIdentifier=arc_app, WFSelectedApp={"BundleIdentifier": arc_app, "Name": "Arc to Reader"})
add("exit")
add("conditional", GroupingIdentifier=missing_input, WFControlFlowMode=2)

def notify(answer):
    message = result("getvalueforkey", "Dictionary Value", WFGetDictionaryValueType="Value",
                     WFDictionaryKey="message", WFInput=attachment(answer))
    add("notification", WFNotificationActionTitle="Send to Reader",
        WFNotificationActionBody=token(message), WFNotificationActionSound=False)


input_type = result("getitemtype", "Type", WFInput=attachment(shortcut_input))

# Photos of paper book pages: the inbox reads the text off them. It asks for the
# book's name only when the page does not show it. JPEG at this size because the
# inbox cannot read HEIC and takes 4.5 MB at most.
image_type = result("text.match", "Matches", WFMatchTextPattern="image|photo|heic|jpe?g|png",
                    WFMatchTextCaseSensitive=False, text=token(input_type))
photos = start_if(image_type, 100)
each = uid()
add("repeat.each", GroupingIdentifier=each, WFControlFlowMode=0, WFInput=attachment(shortcut_input))
small = result("image.resize", "Resized Image", WFImageResizeKey="Longest Edge", WFImageResizeLength="1800",
               WFImage=attachment({"Type": "Variable", "VariableName": "Repeat Item"}))
jpeg = result("image.convert", "Converted Image", WFImageFormat="JPEG", WFImageCompressionQuality=0.8,
              WFImagePreserveMetadata=False, WFInput=attachment(small))
read = result("downloadurl", "Contents of URL", WFURL=save_url, WFHTTPMethod="POST", ShowHeaders=True,
              WFHTTPHeaders=fields({"Authorization": "Bearer " + key, "Content-Type": "image/jpeg"}),
              WFHTTPBodyType="File", WFRequestVariable=attachment(jpeg))
clip, guess = (
    result("getvalueforkey", label, WFGetDictionaryValueType="Value", WFDictionaryKey=name,
           WFInput=attachment(read))
    for name, label in (("clip", "Clip"), ("guess", "Guess"))
)
unnamed = start_if(clip, 100)
book = result("ask", "Provided Input", WFAskActionPrompt="Which book is this from?", WFInputType="Text",
              WFAskActionDefaultAnswer=token(guess))
save(clip=clip, book=book)
add("conditional", GroupingIdentifier=unnamed, WFControlFlowMode=1)
add("getvariable", WFVariable=attachment(read))
notify(result("conditional", "If Result", GroupingIdentifier=unnamed, WFControlFlowMode=2))
add("repeat.each", GroupingIdentifier=each, WFControlFlowMode=2)
add("exit")
add("conditional", GroupingIdentifier=photos, WFControlFlowMode=2)

safari = start_if(input_type, 99, WFConditionalActionString=token("Safari"))
selection, page_url, page_title = (
    result("properties.safariwebpage", label,
           WFContentItemPropertyName=label, WFInput=attachment(shortcut_input))
    for label in ("Page Selection", "Page URL", "Name")
)
save(text=selection, url=page_url, title=page_title)
add("conditional", GroupingIdentifier=safari, WFControlFlowMode=1)
# Text is passed once, so a link inside a paragraph stays part of the selection.
save(input=shortcut_input)
response = result("conditional", "If Result", GroupingIdentifier=safari, WFControlFlowMode=2)
notify(response)

workflow = {
    "WFWorkflowClientVersion": "2607.0.2",
    "WFWorkflowMinimumClientVersion": 900,
    "WFWorkflowMinimumClientVersionString": "900",
    "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4292093695, "WFWorkflowIconGlyphNumber": 59446},
    "WFWorkflowImportQuestions": [],
    "WFWorkflowTypes": ["ActionExtension", "QuickActions"],
    "WFQuickActionSurfaces": ["Services"],
    "WFWorkflowInputContentItemClasses": [
        "WFURLContentItem", "WFSafariWebPageContentItem", "WFStringContentItem", "WFRichTextContentItem",
        "WFImageContentItem", "WFPhotoMediaContentItem",
    ],
    "WFWorkflowOutputContentItemClasses": [],
    "WFWorkflowHasShortcutInputVariables": True,
    "WFWorkflowActions": actions,
}
with Path(sys.argv[2]).open("wb") as output:
    plistlib.dump(workflow, output, fmt=plistlib.FMT_BINARY)
