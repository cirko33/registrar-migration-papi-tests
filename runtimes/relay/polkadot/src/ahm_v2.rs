// Copyright (C) Polkadot Fellows.
// This file is part of Polkadot.

// Polkadot is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// Polkadot is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.

// You should have received a copy of the GNU General Public License
// along with Polkadot. If not, see <http://www.gnu.org/licenses/>.

//! AHM v2 migration wiring: the relay-chain side of moving account, proxy, registrar and HRMP
//! state to the Coretime chain.
//!
//! Compiled only with the `ahm-v2` feature, which released runtimes do not enable. The
//! integration tests turn it on to drive the real runtime.

pub mod lockdown;

use crate::{
	xcm_config::{CoretimeLocation, XcmRouter},
	AccountId, BrokerId, BrokerPalletId, CrowdloanId, DelegatedStakingPalletId, OnDemandPalletId,
	Paras, ParasUnsignedPriority, PoolsPalletId, ProxyType, Registrar, RegistrarRelay, Runtime,
	RuntimeEvent, RuntimeOrigin, Timestamp, TransparentProxyType, TreasuryPalletId,
};
use alloc::{vec, vec::Vec};
use codec::Encode;
use frame_support::{
	parameter_types,
	storage::with_storage_layer,
	traits::{ConstU32, Contains, EnsureOrigin, Equals},
};
use frame_system::EnsureRoot;
use migrator_types::PortableProxyType;
use pallet_xcm::EnsureXcm;
use polkadot_primitives::{
	HeadData, Id as ParaId, ValidationCode, MAX_CODE_SIZE, MAX_HEAD_DATA_SIZE, MIN_CODE_SIZE,
};
use polkadot_runtime_constants::{currency::UNITS, system_parachain::ASSET_HUB_ID, time::DAYS};
use registrar_primitives::MessageToPara;
use registrar_primitives_v02::ParachainRegistrar as ReleasedRegistrar;
use runtime_parachains::{
	configuration, origin as parachains_origin,
	paras::{FutureCodeHash, ParaLifecycle, UpgradeRestrictionSignal, UpgradeStrategy},
};
use sp_runtime::{traits::AccountIdConversion, DispatchResult};
use xcm::prelude::*;

parameter_types! {
	pub const AhParaId: u32 = ASSET_HUB_ID;
	pub const CtFreeBuffer: u128 = UNITS;
}

/// The pots of this chain, left for Sweep.
pub struct SweptAccounts;
impl Contains<AccountId> for SweptAccounts {
	fn contains(who: &AccountId) -> bool {
		[
			TreasuryPalletId::get(),
			BrokerPalletId::get(),
			OnDemandPalletId::get(),
			CrowdloanId::get(),
			PoolsPalletId::get(),
			DelegatedStakingPalletId::get(),
		]
		.into_iter()
		.any(|id| AccountIdConversion::<AccountId>::into_account_truncating(&id) == *who)
	}
}

impl pallet_rc2_migrator::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type SendXcm = XcmRouter;
	type CtParaId = BrokerId;
	type AhParaId = AhParaId;
	type CtFreeBuffer = CtFreeBuffer;
	type TimeProvider = Timestamp;
	type CtOrigin = EnsureXcm<Equals<CoretimeLocation>>;
	type AdminOrigin = EnsureRoot<AccountId>;
	type PreMigrationCalls = frame_support::traits::Everything;
	type IntraMigrationCalls = lockdown::CallsEnabledDuringMigration;
	type PostMigrationCalls = lockdown::CallsEnabledAfterMigration;
	type SweptAccounts = SweptAccounts;
	type NoteAwaitingFirstHead = NoteAwaitingFirstHead;
}

pub struct NoteAwaitingFirstHead;
impl pallet_rc2_migrator::registrar::NoteAwaitingFirstHead for NoteAwaitingFirstHead {
	fn note(para_id: u32) {
		RegistrarRelay::note_migrated_awaiting_first_head(para_id)
	}
}

/// `RegistrarPara::receive` on the Coretime chain, as this chain encodes it. The index is the one
/// `RegistrarPara` has in the Coretime chain's `construct_runtime!`.
#[derive(Encode)]
enum CoretimeRuntimeCall {
	#[codec(index = 60)]
	RegistrarPara(RegistrarParaCall),
}

#[derive(Encode)]
enum RegistrarParaCall {
	#[codec(index = 0)]
	Receive(MessageToPara),
}

/// Sends registrar reports to the Coretime chain, where they land as Root.
pub struct SendRegistrarToCoretime;
impl pallet_registrar_relay::SendToPara for SendRegistrarToCoretime {
	fn send(message: MessageToPara) -> Result<(), ()> {
		let call = CoretimeRuntimeCall::RegistrarPara(RegistrarParaCall::Receive(message)).encode();
		let program = Xcm(vec![
			UnpaidExecution { weight_limit: Unlimited, check_origin: None },
			Transact {
				origin_kind: OriginKind::Superuser,
				fallback_max_weight: None,
				call: call.into(),
			},
		]);
		send_xcm::<XcmRouter>(CoretimeLocation::get(), program).map(|_| ()).map_err(|_| ())
	}
}

/// The Coretime chain, sending as `OriginKind::Native`.
pub struct EnsureCoretime;
impl EnsureOrigin<RuntimeOrigin> for EnsureCoretime {
	type Success = ();

	fn try_origin(o: RuntimeOrigin) -> Result<Self::Success, RuntimeOrigin> {
		match <RuntimeOrigin as Into<Result<parachains_origin::Origin, RuntimeOrigin>>>::into(
			o.clone(),
		) {
			Ok(parachains_origin::Origin::Parachain(id)) if id == BrokerId::get().into() => Ok(()),
			_ => Err(o),
		}
	}

	#[cfg(feature = "runtime-benchmarks")]
	fn try_successful_origin() -> Result<RuntimeOrigin, ()> {
		Ok(parachains_origin::Origin::Parachain(BrokerId::get().into()).into())
	}
}

/// `paras_registrar`, as `pallet-registrar-relay` drives it.
///
/// The released `polkadot-runtime-common` has only the first three functions. The rest follows
/// polkadot-sdk PR 13919.
pub struct RelayRegistrar;
impl registrar_primitives::ParachainRegistrar for RelayRegistrar {
	type AccountId = AccountId;

	fn check_onboarding(head_len: u32, code_len: u32) -> Result<(), ()> {
		<Registrar as ReleasedRegistrar>::check_onboarding(head_len, code_len)
	}

	fn is_registered(para_id: u32) -> bool {
		<Registrar as ReleasedRegistrar>::is_registered(para_id)
	}

	fn register(
		manager: AccountId,
		para_id: u32,
		genesis_head: Vec<u8>,
		validation_code: Vec<u8>,
	) -> DispatchResult {
		<Registrar as ReleasedRegistrar>::register(manager, para_id, genesis_head, validation_code)
	}

	fn deregister(para_id: u32) -> DispatchResult {
		let id = ParaId::from(para_id);
		with_storage_layer(|| {
			// A retry after a lost answer: cleanup is already scheduled.
			if matches!(
				Paras::lifecycle(id),
				Some(ParaLifecycle::OffboardingParathread | ParaLifecycle::OffboardingParachain)
			) {
				return Ok(());
			}
			<Registrar as polkadot_runtime_common::traits::Registrar>::deregister(id)
		})
	}

	fn check_head_data(head_len: u32) -> Result<(), ()> {
		let max = configuration::ActiveConfig::<Runtime>::get().max_head_data_size;
		if head_len <= max {
			Ok(())
		} else {
			Err(())
		}
	}

	fn set_current_head(para_id: u32, head: Vec<u8>) {
		runtime_parachains::set_current_head::<Runtime>(ParaId::from(para_id), HeadData(head));
	}

	fn check_code_upgrade(para_id: u32, code_len: u32) -> Result<(), ()> {
		let id = ParaId::from(para_id);
		let max = configuration::ActiveConfig::<Runtime>::get().max_code_size;
		// `paras::can_upgrade_validation_code`, which the released crate keeps private.
		let can_upgrade = FutureCodeHash::<Runtime>::get(id).is_none() &&
			UpgradeRestrictionSignal::<Runtime>::get(id).is_none();
		if !Paras::is_valid_para(id) || !can_upgrade || code_len > max || code_len < MIN_CODE_SIZE {
			return Err(());
		}
		Ok(())
	}

	fn schedule_code_upgrade(para_id: u32, validation_code: Vec<u8>) -> DispatchResult {
		runtime_parachains::schedule_code_upgrade::<Runtime>(
			ParaId::from(para_id),
			ValidationCode(validation_code),
			UpgradeStrategy::ApplyAtExpectedBlock,
		)
	}
}

impl pallet_registrar_relay::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type ParaOrigin = EnsureCoretime;
	type SendToPara = SendRegistrarToCoretime;
	type Registrar = RelayRegistrar;
	type MaxHeadDataSize = ConstU32<MAX_HEAD_DATA_SIZE>;
	type MaxCodeSize = ConstU32<MAX_CODE_SIZE>;
	type MaxPendingRegistrations = ConstU32<128>;
	type CodeUpgradeValidPeriod = ConstU32<DAYS>;
	type UnsignedPriority = ParasUnsignedPriority;
	type WeightInfo = pallet_registrar_relay::weights::SubstrateWeight<Runtime>;
}

/// Which proxy permissions travel to the Coretime chain. The others have no meaning there, so
/// their definitions stay here.
impl TryFrom<TransparentProxyType<ProxyType>> for PortableProxyType {
	type Error = ();

	fn try_from(t: TransparentProxyType<ProxyType>) -> Result<Self, ()> {
		match t.0 {
			ProxyType::Any => Ok(PortableProxyType::Any),
			ProxyType::NonTransfer => Ok(PortableProxyType::NonTransfer),
			ProxyType::CancelProxy => Ok(PortableProxyType::CancelProxy),
			ProxyType::ParaRegistration => Ok(PortableProxyType::ParaRegistration),
			ProxyType::Governance |
			ProxyType::Staking |
			ProxyType::Auction |
			ProxyType::NominationPools => Err(()),
		}
	}
}

#[cfg(test)]
mod tests {
	use crate::{ProxyType, Runtime, RuntimeCall, TransparentProxyType};
	use codec::Encode;
	use migrator_types::PortableProxyType;
	use pallet_ct_migrator::{Rc2MigratorCall, Rc2RuntimeCall};

	/// Which proxy permissions travel to the Coretime chain, one assertion per variant so a new
	/// variant has to be classified here.
	#[test]
	fn proxy_permissions_that_travel() {
		for (proxy_type, portable) in [
			(ProxyType::Any, Some(PortableProxyType::Any)),
			(ProxyType::NonTransfer, Some(PortableProxyType::NonTransfer)),
			(ProxyType::CancelProxy, Some(PortableProxyType::CancelProxy)),
			(ProxyType::ParaRegistration, Some(PortableProxyType::ParaRegistration)),
			(ProxyType::Governance, None),
			(ProxyType::Staking, None),
			(ProxyType::Auction, None),
			(ProxyType::NominationPools, None),
		] {
			assert_eq!(
				PortableProxyType::try_from(TransparentProxyType(proxy_type)).ok(),
				portable,
				"{proxy_type:?}"
			);
		}
	}

	/// Ensure the pallet + call index aligns.
	#[test]
	fn the_coretime_chain_encodes_this_chains_calls_correctly() {
		assert_eq!(
			Rc2RuntimeCall::Rc2Migrator(Rc2MigratorCall::CtReady).encode(),
			RuntimeCall::Rc2Migrator(pallet_rc2_migrator::Call::<Runtime>::ct_ready {}).encode(),
		);
	}
}
