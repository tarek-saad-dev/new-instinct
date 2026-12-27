"""The page reader on a real browser and the exam site: python3 desktop/test_page.py"""
import json, os, re, subprocess, sys, tempfile, time, urllib.request
here = os.path.dirname(os.path.abspath(__file__))
os.environ["BROWSER_DEBUG_PORT"] = "9333"
sys.path.insert(0, here)
import page

site = subprocess.Popen([sys.executable, here + "/../bench/site.py", "8098"])
chrome = subprocess.Popen(["google-chrome", "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--window-size=1280,800", "--remote-debugging-port=9333", "--user-data-dir=" + tempfile.mkdtemp(), "http://127.0.0.1:8098/shop"], stderr=subprocess.DEVNULL)


def do(action, **k):
    try:
        return page.do({"action": "page_" + action, **k})["text"]
    except page.PageError as e:
        return "ERR " + str(e)


def ref(text, what):
    found = re.findall(r"\[(\d+)\] [^\n]*" + what, text)
    assert found, (what, text)
    return int(found[-1])


def go(path):
    page.current().call("Page.navigate", {"url": "http://127.0.0.1:8098" + path})
    time.sleep(1)
    return do("read")


try:
    for _ in range(40):
        t = do("read")
        if "دور على منتج" in t:
            break
        time.sleep(0.5)
    assert "lies over the page" in t and "covered" in do("click", ref=ref(t, "بحث")), t
    t = do("click", ref=ref(t, "موافق"))
    assert "lies over" not in t
    t = do("fill", ref=ref(t, "دور"), text="شامبو الأرجان", submit=True)
    t = do("click", ref=ref(t, "التفاصيل"))
    assert t.startswith("Page: شامبو الأرجان 500"), t
    t = do("click", ref=ref(t, "زود"))
    t = do("click", ref=ref(t, "أضف"))
    t = do("click", ref=ref(t, "روح"))
    t = do("fill", ref=ref(t, 'field "كود'), text="CUT10")
    t = do("click", ref=ref(t, "طبق"))
    assert "تأكيد الطلب" in do("click", ref=ref(t, "أكد")) and "message box" in do("click", ref=1)
    assert "رقم الطلب CT-" in do("dialog", accept=True)
    t = go("/booking")
    assert "no such choice" in do("fill", ref=ref(t, "الخدمة"), text="حلاقة")
    assert '= "قص ودقن"' in do("fill", ref=ref(t, "الخدمة"), text="قص ودقن")
    assert "YYYY-MM-DD" in do("fill", ref=ref(do("read"), "اليوم"), text="5/1/2027")
    do("fill", ref=ref(do("read"), "اليوم"), text="2027-01-05")
    time.sleep(1)
    t = do("read")
    assert "disabled" in do("click", ref=ref(t, "19:00")) and "(on)" in do("click", ref=ref(t, "19:30")).split("19:30")[1][:8]
    assert re.search(r"\n1 \| .+ \| \d+ ج", go("/bills"))
    assert "Address: http" in go("/m/2") and "there is no control" in do("click", ref=99)
    truth = json.loads(urllib.request.build_opener(urllib.request.ProxyHandler({})).open("http://127.0.0.1:8098/_truth").read())
    assert [x["data"] for x in truth["log"] if x["what"] == "order"] == [{"id": 1, "n": 2, "code": "CUT10"}]
    print("PASS the page is read and used by its controls")
finally:
    chrome.kill()
    site.kill()
