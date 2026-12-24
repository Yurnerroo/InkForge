"""Shared fixtures: keep the launcher tests away from a real InDesign.

On a machine with InDesign installed, a real COM dispatch would launch it, so
every test in this package gets a fake ``win32com`` that refuses to connect.
"""

from __future__ import annotations

import sys
import types

import pytest

from inkforge.launcher import indesign_bridge


@pytest.fixture(autouse=True)
def blocked_indesign(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Replace ``win32com`` for every test; returns the ProgIDs tried."""
    attempts: list[str] = []

    def refuse(prog_id: str) -> None:
        attempts.append(prog_id)
        raise OSError("InDesign is blocked in tests")

    fake_client = types.SimpleNamespace(
        gencache=types.SimpleNamespace(EnsureDispatch=refuse)
    )
    monkeypatch.setitem(sys.modules, "win32com", types.SimpleNamespace(client=fake_client))
    monkeypatch.setitem(sys.modules, "win32com.client", fake_client)
    # Do not let installed InDesign versions in the registry affect results.
    monkeypatch.setattr(indesign_bridge, "_find_indesign_prog_ids", lambda: [])
    return attempts


@pytest.fixture
def unavailable_indesign(
    blocked_indesign: list[str], monkeypatch: pytest.MonkeyPatch
) -> list[str]:
    """Reach the (refused) connection on any OS, past the Windows-only guard."""
    fake_client = sys.modules["win32com.client"]
    monkeypatch.setattr(indesign_bridge, "_win32com_client", lambda: fake_client)
    return blocked_indesign
